#include "webgpu/GlslTranslation.hpp"
#include "webgpu/M1Preview.hpp"

#define GLFW_INCLUDE_NONE
#include <GLFW/glfw3.h>

#include <array>
#include <cassert>
#include <chrono>
#include <cmath>
#include <fstream>
#include <iostream>
#include <iterator>
#include <memory>
#include <stdexcept>
#include <thread>

using Preview = webgpu::M1Preview;
using namespace std::chrono_literals;

namespace {
constexpr uint32_t size = 64;
constexpr float time = .25f;
constexpr auto background = R"(
@fragment fn fs_main() -> @location(0) vec4f {
    return vec4f(64.0, 128.0, 192.0, 255.0) / 255.0;
})";
constexpr auto feedback = R"(
@group(0) @binding(2) var history: texture_2d<f32>;
@group(0) @binding(3) var linear_clamp: sampler;
@fragment fn fs_main(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
    let previous = textureSample(history, linear_clamp, pixel.xy / vec2f(textureDimensions(history)));
    return vec4f(previous.r * .5 + .1, previous.g * .5, previous.b * .25, 1);
})";
constexpr auto glslSource = R"(#version 330
out vec4 fragColor;
void main() { fragColor = vec4(0.0, 1.0, 0.0, 0.5); }
)";

void waitReady(Preview& preview) {
    const auto deadline = std::chrono::steady_clock::now() + 5s;
    while (!preview.pollPreparation()) {
        glfwPollEvents();
        if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Preparation timed out");
        std::this_thread::sleep_for(1ms);
    }
}

void checkPixel(const std::vector<uint8_t>& frame, unsigned x, unsigned y,
                const std::array<int, 4>& expected, int tolerance = 0) {
    assert(frame.size() == size * size * 4);
    const auto offset = (y * size + x) * 4;
    for (size_t channel = 0; channel < expected.size(); ++channel) {
        const auto actual = frame[offset + channel];
        if (std::abs(static_cast<int>(actual) - expected[channel]) > tolerance) {
            std::cerr << "pixel " << x << "," << y << " channel " << channel << " wanted " << expected[channel]
                      << " got " << static_cast<int>(actual) << '\n';
            std::abort();
        }
    }
}

std::string translatedGlsl() {
    webgpu::GlslTranslationJob job;
    const auto deadline = std::chrono::steady_clock::now() + 10s;
    assert(job.start(webgpu::GlslTranslationTools::fromEnvironment(), glslSource, deadline));
    while (std::chrono::steady_clock::now() < deadline) {
        if (const auto result = job.take()) {
            if (result->status == webgpu::GlslTranslationResult::Status::Success) {
                std::cout << "GLSL " << result->compilerIdentity << ' ' << result->artifactDigest << '\n';
                return result->wgsl;
            }
            for (const auto& diagnostic : result->diagnostics) std::cerr << diagnostic.message << '\n';
            throw std::runtime_error("GLSL translation failed");
        }
        std::this_thread::sleep_for(1ms);
    }
    throw std::runtime_error("GLSL translation timed out");
}

void verify(const std::string& glsl, const std::string& hydra) {
    enum : uint32_t { half = 32 };
    using Blend = Preview::LayerBlend;
    using Feedback = Preview::LayerFeedback;
    assert(webgpu::catalogWgslDraftInterface(feedback, false, true).selfFeedback);
    bool rejected = false;
    try { (void)webgpu::catalogWgslDraftInterface(feedback); }
    catch (const std::invalid_argument&) { rejected = true; }
    assert(rejected);
    glfwDefaultWindowHints();
    glfwWindowHint(GLFW_VISIBLE, GLFW_FALSE);
    glfwWindowHint(GLFW_CLIENT_API, GLFW_NO_API);
    const std::unique_ptr<GLFWwindow, decltype(&glfwDestroyWindow)> outgoing(
        glfwCreateWindow(size, size, "VOSC composition test", nullptr, nullptr), glfwDestroyWindow);
    assert(outgoing);
    Preview preview(outgoing.get());

    const Preview::LayerShader back{size, size, background, {}};
    const Preview::LayerImage upload{2, 2, {255, 0, 0, 255, 0, 255, 0, 255,
                                           0, 0, 255, 255, 255, 255, 255, 255}};
    std::vector<Preview::Layer> layers{
        {back, {0, 0, size, size}, 0, 1, Blend::replace},
        {upload, {4, 4, 16, 16}, 90, 1, Blend::replace},
        {Preview::LayerShader{20, 20, glsl, {}, Feedback::none, true}, {40, 2, 20, 20}, 0, .5f, Blend::alpha},
        {Preview::LayerShader{20, 20, hydra, {}}, {40, 40, 20, 20}, 0, 1, Blend::replace},
        {Preview::LayerShader{16, 16, feedback, {}, Feedback::continuous}, {0, half, 16, 16}, 0, 1, Blend::replace},
        {Preview::LayerImage{1, 1, {128, 0, 0, 128}}, {24, 4, 8, 8}, 0, 1, Blend::add},
        {Preview::LayerBoxes{16, 16, {{0, 0, 2, 1.4f, 0, 1, 0, 1}, {0, 0, 4, 1.4f, 1, 0, 0, 1}}},
         {21, 42, 16, 16}, 0, 1, Blend::alpha},
    };
    assert(preview.prepareLayers(layers, time));
    waitReady(preview);
    preview.presentPrepared();
    assert(preview.visible() && preview.presentedTime == time && preview.feedbackStep() == 1);
    assert(std::string_view(preview.feedbackFormat()) == "rgba8unorm");
    const auto first = preview.readbackFixedFrame();
    checkPixel(first, 6, 6, {0, 0, 255, 255});
    checkPixel(first, 17, 6, {255, 0, 0, 255});
    checkPixel(first, 6, 17, {255, 255, 255, 255});
    checkPixel(first, 17, 17, {0, 255, 0, 255});
    checkPixel(first, 8, 8, {30, 16, 239, 255}, 1);
    checkPixel(first, 50, 12, {48, 160, 144, 207}, 1);
    checkPixel(first, 28, 8, {128, 128, 192, 255}, 1);
    checkPixel(first, 29, 50, {0, 255, 0, 255});
    checkPixel(first, 22, 43, {64, 128, 192, 255});
    const int hydraValue = std::lround((.5 + .5 * std::sin(10.5 / 20)) * 255);
    checkPixel(first, 50, 50, {hydraValue, hydraValue, hydraValue, 255}, 1);
    checkPixel(first, 5, 37, {153, 128, 64, 255}, 1);
    preview.draw();
    assert(preview.feedbackStep() == 2);
    const auto second = preview.readbackFixedFrame();
    checkPixel(second, 5, 37, {102, 64, 16, 255}, 1);

    auto invalid = layers;
    std::get<Preview::LayerShader>(invalid[0].source).wgsl = "@fragment fn invalid() {}";
    rejected = false;
    try { assert(preview.prepareLayers(std::move(invalid), time)); waitReady(preview); }
    catch (const std::runtime_error&) { rejected = true; }
    assert(rejected && preview.feedbackStep() == 2 && preview.readbackFixedFrame() == second);

    auto malformed = layers;
    std::get<Preview::LayerShader>(malformed[3].source).wgsl =
        "@fragment fn fs_main() -> @location(0) vec4f { return; }";
    rejected = false;
    try { preview.prepareLayers(std::move(malformed), time); }
    catch (const std::runtime_error& error) {
        rejected = std::string_view(error.what()).starts_with("WebGPU layer resource setup");
    }
    assert(rejected && preview.feedbackStep() == 2 && preview.readbackFixedFrame() == second);
    // The setup error must leave its already-submitted requests owned by
    // the rejected candidate until they have been polled.
    assert(!preview.prepareLayers(layers, time));
    const auto context = preview.contextId;
    const auto drainDeadline = std::chrono::steady_clock::now() + 5s;
    do {
        assert(!preview.pollPreparation());
        assert(std::chrono::steady_clock::now() < drainDeadline);
        glfwPollEvents();
        std::this_thread::sleep_for(1ms);
    } while (!preview.prepareLayers(layers, time));
    waitReady(preview);
    assert(preview.contextId == context);
    preview.stagePrepared();
    rejected = false;
    try { preview.publishPrepared(false, true); }
    catch (const std::runtime_error&) { rejected = true; }
    assert(rejected);
    preview.cancelPreparation();
    preview.rePresent();
    assert(preview.feedbackStep() == 2 && preview.readbackFixedFrame() == second);
    preview.draw();
    assert(preview.feedbackStep() == 3);
    checkPixel(preview.readbackFixedFrame(), 5, 37, {77, 32, 4, 255}, 1);

    auto& feedbackLayer = std::get<Preview::LayerShader>(layers[4].source);
    feedbackLayer.feedback = Feedback::staticOnce;
    assert(preview.prepareLayers(layers, time));
    waitReady(preview);
    preview.presentPrepared();
    const auto reset = preview.readbackFixedFrame();
    assert(preview.feedbackStep() == 1 && reset == first);
    preview.draw();
    assert(preview.feedbackStep() == 1 && preview.readbackFixedFrame() == reset);

    std::get<Preview::LayerShader>(layers[0].source).feedback = Feedback::continuous;
    rejected = false;
    try { preview.prepareLayers(std::move(layers), time); }
    catch (const std::invalid_argument&) { rejected = true; }
    assert(rejected && preview.feedbackStep() == 1 && preview.readbackFixedFrame() == reset);
    std::cout << "Layer composition passed on " << preview.backend << " / " << preview.adapter
              << " at " << preview.width << 'x' << preview.height << " time=" << time
              << " context=" << preview.contextId << " frames=" << preview.frames << '\n';
}
} // namespace

int main(int argc, char** argv) {
    assert(argc == 2 || argc == 3);
    std::ifstream input(argv[1]);
    assert(input);
    const std::string hydra{std::istreambuf_iterator<char>(input), {}};
    std::cout << "Triode WGSL " << webgpu::shaderDigest(hydra) << '\n';
    if (!glfwInit()) return 1;
    try {
        const auto glsl = translatedGlsl();
        verify(glsl, hydra);
        if (argc == 3) {
            const std::filesystem::path fixture(argv[2]);
            std::ofstream(fixture / "translated.frag") << glslSource;
            std::ofstream(fixture / "translated.wgsl") << glsl;
            std::ofstream(fixture / "background.wgsl") << background;
            std::ofstream(fixture / "feedback.wgsl") << feedback;
        }
        glfwTerminate();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        glfwTerminate();
        return 1;
    }
}
