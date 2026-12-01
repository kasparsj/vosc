#ifdef VOSC_WEBGPU_M1

#include "Replay.hpp"
#include "GlslTranslation.hpp"
#include "M1Preview.hpp"
#include "../scene/SceneFile.hpp"
#include "ofxOscReceiver.h"
#include <GLFW/glfw3.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <csignal>
#include <cstdlib>
#include <iostream>
#include <numeric>
#include <stdexcept>
#include <string_view>

namespace webgpu {
namespace {

using Clock = std::chrono::steady_clock;

struct GlfwSession {
    GlfwSession() {
        if (!glfwInit()) throw std::runtime_error("Could not initialize the WebGPU window system");
    }

    ~GlfwSession() { glfwTerminate(); }
};

class ReplayTelemetry {
public:
    static bool enabled() {
        const auto* value = std::getenv("VOSC_WEBGPU_REPLAY_TELEMETRY");
        return value && std::string_view(value) == "1";
    }

    void accepted(const M1Preview& preview, bool reset = false) {
        const auto now = Clock::now();
        if (reset) {
            count = 0;
            next = 0;
        } else {
            using Milliseconds = std::chrono::duration<double, std::milli>;
            samples[next] = Milliseconds(now - previous).count();
            next = (next + 1) % samples.size();
            count = std::min(count + 1, samples.size());
        }
        previous = now;
        if (!reset && now - lastReport < std::chrono::seconds(1)) return;
        lastReport = now;
        auto stats = ofJson{{"min", nullptr}, {"mean", nullptr}, {"max", nullptr}};
        if (count) {
            const auto end = samples.begin() + count;
            const auto [low, high] = std::minmax_element(samples.begin(), end);
            stats = {{"min", *low}, {"mean", std::accumulate(samples.begin(), end, 0.0) / count}, {"max", *high}};
        }
        const auto evidence = ofJson{{"backend", preview.backend}, {"adapter", preview.adapter},
            {"context", preview.contextId}, {"frame", preview.frames}, {"sample_count", count},
            {"frame_interval_ms", std::move(stats)}};
        std::cout << "VOSC_WEBGPU_TELEMETRY " << evidence.dump() << std::endl;
    }

private:
    std::array<double, 120> samples{};
    size_t count = 0;
    size_t next = 0;
    Clock::time_point previous;
    Clock::time_point lastReport;
};

struct ReplayControls {
    explicit ReplayControls(const scene::WebGpuReplay& replay, const WgslDraftInterface& interface)
        : values(interface.controls.size()) {
        for (const auto& slot : replay.slots) samples.emplace(slot, 0);
        for (const auto& control : interface.controls)
            values.at(control.offset / sizeof(M1Preview::ControlLane)) = control.defaultValue;
        std::map<std::string, unsigned> components;
        for (const auto& binding : replay.bindings) {
            const auto control = std::find_if(interface.controls.begin(), interface.controls.end(),
                [&](const auto& item) { return item.name == binding.name; });
            if (control == interface.controls.end() || !control->active || binding.component >= control->arity)
                throw std::runtime_error("WebGPU replay binding does not match shader control " + binding.name);
            components[binding.name]++;
            const auto lane = control->offset / sizeof(M1Preview::ControlLane);
            values[lane][binding.component] = static_cast<float>(binding.low);
            if (!binding.slot.empty()) ranges.emplace(binding.slot, Range{lane, binding.component, binding.low, binding.high});
        }
        for (const auto& control : interface.controls) {
            if (components.contains(control.name) && components.at(control.name) != control.arity)
                throw std::runtime_error("WebGPU replay binding is incomplete for " + control.name);
        }
    }

    bool receive(ofxOscReceiver& receiver) {
        bool changed = false;
        ofxOscMessage message;
        for (int i = 0; i < 128 && receiver.getNextMessage(message); ++i) {
            if (message.getAddress() != "/input/data" || message.getNumArgs() != 2 ||
                message.getArgType(0) != OFXOSC_TYPE_STRING || message.getArgType(1) != OFXOSC_TYPE_FLOAT) continue;
            const auto sample = samples.find(message.getArgAsString(0));
            const auto value = message.getArgAsFloat(1);
            if (sample == samples.end() || !std::isfinite(value) || value < 0 || value > 1 || sample->second == value) continue;
            sample->second = value;
            const auto [first, last] = ranges.equal_range(sample->first);
            for (auto item = first; item != last; ++item) {
                const auto& range = item->second;
                auto& component = values[range.lane][range.component];
                const auto next = static_cast<float>(std::lerp(range.low, range.high, static_cast<double>(value)));
                changed |= component != next;
                component = next;
            }
        }
        return changed;
    }

    std::vector<M1Preview::ControlLane> values;

private:
    struct Range { size_t lane; unsigned component; double low; double high; };
    std::map<std::string, float> samples;
    std::multimap<std::string, Range> ranges;
};

WgslDraftInterface replayInterface(const scene::WebGpuReplay& replay, bool layered = false) {
    if (shaderDigest(replay.shader) != replay.shaderDigest || shaderDigest(replay.original) != replay.originalDigest)
        throw std::runtime_error("WebGPU replay source does not match SHA-256");
    if (replay.layout.empty())
        return catalogWgslDraftInterface(replay.shader, replay.profile == "hydra-tsl-wgsl-v1",
                                         layered && replay.profile == "wgsl-v1");
    if (shaderDigest(replay.layout) != replay.layoutDigest)
        throw std::runtime_error("WebGPU replay layout does not match SHA-256");
    auto profile = classifyGlsl(replay.layout, GlslDraftProfile::Ordinary);
    bool feedback = false;
    if (profile.status != GlslProfileResult::Status::Ready && replay.profile == "hydra-translated-wgsl-v1") {
        profile = classifyGlsl(replay.layout, GlslDraftProfile::HydraSelfFeedback);
        feedback = profile.status == GlslProfileResult::Status::Ready;
    }
    if (profile.status != GlslProfileResult::Status::Ready)
        throw std::runtime_error("WebGPU replay control layout is outside the translated GLSL profile");
    return {std::move(profile.controls), feedback};
}

bool prepareReplayLayers(M1Preview& preview, const scene::File& file) {
    using Blend = M1Preview::LayerBlend;
    using Feedback = M1Preview::LayerFeedback;
    std::vector<M1Preview::Layer> layers;
    layers.reserve(file.webGpuLayers.size());
    for (const auto& layer : file.webGpuLayers) {
        const auto readSource = [&]() -> decltype(M1Preview::Layer::source) {
            if (layer.boxes) {
                M1Preview::LayerBoxes boxes{layer.width, layer.height, {}};
                boxes.instances.reserve(layer.boxes->size());
                for (const auto& box : *layer.boxes) {
                    boxes.instances.push_back({box.center[0], box.center[1], box.center[2], box.size,
                        box.color[0], box.color[1], box.color[2], box.color[3]});
                }
                return boxes;
            }
            if (!layer.replay) {
                if (shaderDigest(layer.imageBytes) != layer.imageDigest)
                    throw std::runtime_error("WebGPU layer image does not match SHA-256");
                return M1Preview::LayerImage{layer.width, layer.height, layer.imageRgba};
            }
            const auto& replay = *layer.replay;
            const auto interface = replayInterface(replay, true);
            const auto feedback = layer.feedback == "continuous" ? Feedback::continuous :
                layer.feedback == "static" ? Feedback::staticOnce : Feedback::none;
            if (interface.selfFeedback != (feedback != Feedback::none))
                throw std::runtime_error("WebGPU layer feedback mode does not match its shader interface");
            ReplayControls controls(replay, interface);
            return M1Preview::LayerShader{layer.width, layer.height, replay.shader, std::move(controls.values),
                                          feedback, !replay.layout.empty()};
        };
        const auto blend = layer.blend == "replace" ? Blend::replace : layer.blend == "add" ? Blend::add : Blend::alpha;
        layers.push_back({readSource(), layer.rect, layer.rotation, layer.opacity, blend});
    }
    return preview.prepareLayers(std::move(layers));
}

ofJson replayPixels(const M1Preview& preview) {
    auto samples = ofJson::array();
    for (const auto& pixel : preview.pixels)
        samples.push_back({{"x", pixel.x}, {"y", pixel.y}, {"rgba", pixel.rgba}});
    return samples;
}

std::atomic<bool> layerReloadRequested{false};
static_assert(decltype(layerReloadRequested)::is_always_lock_free);

void requestLayerReload(int) { layerReloadRequested.store(true, std::memory_order_relaxed); }

class LayerReload {
public:
    explicit LayerReload(const scene::File& scene) : original(scene), enabled(!scene.webGpuLayers.empty()) {
        if (!enabled) return;
        struct sigaction action{};
        sigemptyset(&action.sa_mask);
        action.sa_handler = requestLayerReload;
        action.sa_flags = SA_RESTART;
        if (sigaction(SIGHUP, &action, &previous) != 0)
            throw std::runtime_error("Could not listen for WebGPU scene reload");
    }

    ~LayerReload() {
        if (enabled) sigaction(SIGHUP, &previous, nullptr);
    }

    bool update(M1Preview& preview) {
        if (!enabled) return false;
        if (!deadline) (void)preview.pollPreparation();  // Drain a canceled compilation.
        if (layerReloadRequested.exchange(false, std::memory_order_relaxed)) {
            try {
                if (deadline) throw std::runtime_error("A WebGPU scene reload is already preparing");
                const auto candidate = scene::load(original.path);
                if (candidate.webGpuLayers.empty() || candidate.width != original.width || candidate.height != original.height)
                    throw std::runtime_error("WebGPU layer reload requires a layered scene with the same size");
                if (!prepareReplayLayers(preview, candidate))
                    throw std::runtime_error("A canceled WebGPU scene reload is still draining");
                deadline = Clock::now() + std::chrono::seconds(15);
            } catch (const std::exception& error) {
                report(preview, "rejected", error.what());
            }
        }
        if (!deadline) return false;

        bool presenting = false;
        try {
            if (Clock::now() >= *deadline) throw std::runtime_error("WebGPU scene reload preparation timed out");
            if (!preview.pollPreparation()) return false;
            preview.stagePrepared();
            presenting = true;
            preview.publishPrepared();
        } catch (const std::exception& error) {
            preview.cancelPreparation();
            deadline.reset();
            if (preview.presentationIndeterminate() || preview.deviceLost()) throw;
            if (presenting) preview.rePresent();
            report(preview, "rejected", error.what());
            return false;
        }
        deadline.reset();
        report(preview, "applied");
        return true;
    }

private:
    static void report(const M1Preview& preview, const char* status, const char* reason = nullptr) {
        auto evidence = ofJson{{"status", status}, {"context", preview.contextId},
            {"frame", preview.frames}, {"feedback_step", preview.feedbackStep()}};
        if (reason) evidence["reason"] = reason;
        else evidence["pixels"] = replayPixels(preview);
        std::cout << "VOSC_WEBGPU_RELOAD " << evidence.dump() << std::endl;
    }

    const scene::File& original;
    const bool enabled;
    struct sigaction previous{};
    std::optional<Clock::time_point> deadline;
};

} // namespace

int runSceneReplay(const scene::File& file, unsigned int oscPort, int fps, std::pair<int, int> size) {
    const auto* replay = file.webGpuReplay ? &*file.webGpuReplay : nullptr;
    std::optional<WgslDraftInterface> interface;
    std::optional<ReplayControls> controls;
    if (replay) {
        interface.emplace(replayInterface(*replay));
        controls.emplace(*replay, *interface);
    }
    ofxOscReceiver receiver;
    if (oscPort && replay && !replay->slots.empty()) {
        ofxOscReceiverSettings settings;
        settings.port = oscPort;
        settings.reuse = false;
        if (!receiver.setup(settings)) throw std::runtime_error("Could not listen on OSC port " + std::to_string(oscPort));
    }

    GlfwSession glfw;
    M1Preview preview(size.first, size.second, file.title);
    const bool prepared = replay ?
        preview.prepare(replay->shader, replay->layout.empty() ? "fs_main" : "main", controls->values, {}, interface->selfFeedback) :
        prepareReplayLayers(preview, file);
    if (!prepared)
        throw std::runtime_error("Could not start preparing the WebGPU replay");
    const auto preparationDeadline = Clock::now() + std::chrono::seconds(15);
    while (!preview.pollPreparation()) {
        if (Clock::now() >= preparationDeadline) throw std::runtime_error("WebGPU replay preparation timed out");
        glfwWaitEventsTimeout(0.005);
    }
    preview.presentPrepared();
    LayerReload reload(file);
    auto evidence = ofJson{{"backend", preview.backend}, {"adapter", preview.adapter}, {"frame", preview.frames},
        {"size", {preview.width, preview.height}}, {"context", preview.contextId},
        {"feedback_step", preview.feedbackStep()}, {"pixels", replayPixels(preview)}};
    if (replay) evidence["shader_sha256"] = replay->shaderDigest;
    else evidence["layers"] = file.webGpuLayers.size();
    std::cout << "VOSC_WEBGPU_REPLAY " << evidence.dump() << '\n'
              << "VOSC_SCENE_READY frame=" << preview.frames << " title=" << file.title << std::endl;

    std::optional<ReplayTelemetry> telemetry;
    if (ReplayTelemetry::enabled()) {
        telemetry.emplace();
        telemetry->accepted(preview, true);
    }
    const auto interval = std::chrono::duration<double>(1.0 / fps);
    while (!preview.shouldClose()) {
        const auto nextFrame = Clock::now() + interval;
        bool reloaded = false;
        if (oscPort && controls && controls->receive(receiver)) {
            preview.stageControls(controls->values);
            preview.publishControls();
        } else {
            reloaded = reload.update(preview);
            if (!reloaded) preview.draw();
        }
        if (telemetry) telemetry->accepted(preview, reloaded);
        while (!preview.shouldClose()) {
            const std::chrono::duration<double> remaining = nextFrame - Clock::now();
            if (remaining.count() <= 0) break;
            glfwWaitEventsTimeout(remaining.count());
        }
        glfwPollEvents();
    }
    return EXIT_SUCCESS;
}

} // namespace webgpu

#endif
