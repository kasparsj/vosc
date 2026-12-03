#ifdef VOSC_WEBGPU_M1

#include "M1Preview.hpp"
#include <webgpu/webgpu_cpp.h>

#define GLFW_INCLUDE_NONE
#ifdef __APPLE__
#define GLFW_EXPOSE_NATIVE_COCOA
#else
#define GLFW_EXPOSE_NATIVE_X11
#endif
#include <GLFW/glfw3.h>
#include <GLFW/glfw3native.h>
#if defined(__linux__)
#undef Status
#undef Success
#endif

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <numbers>
#include <stdexcept>
#include <string_view>
#include <type_traits>
#include <utility>
#ifdef VOSC_RECOVERY_TESTING
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <thread>
#endif

#ifdef __APPLE__
void* voscM1MetalLayer(void* cocoaWindow);
#endif

namespace webgpu {
namespace {

constexpr auto waitOnly = wgpu::CallbackMode::WaitAnyOnly;
using Clock = std::chrono::steady_clock;
constexpr auto frameTimeout = std::chrono::seconds(1);
constexpr uint64_t rendererUniformBytes = 16;
constexpr uint32_t bytesPerRow = 256;
uint64_t nextContextId = 0;

constexpr auto vertexSource = R"(
struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}

@vertex fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
    let uv = vec2f(f32((vertex << 1u) & 2u), f32(vertex & 2u));
    return VertexOutput(vec4f(2.0 * uv.x - 1.0, 1.0 - 2.0 * uv.y, 0.0, 1.0), uv);
}
)";

constexpr auto layerSource = R"(
struct Transform {
    rect: vec4f,
    rotation_viewport: vec4f,
    opacity: vec4f,
}
struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}
@group(0) @binding(0) var<uniform> transform: Transform;
@group(0) @binding(1) var pixels: texture_2d<f32>;
@group(0) @binding(2) var linear_clamp: sampler;

@vertex fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
    let corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1),
                                 vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));
    let uv = corners[vertex];
    let local = (uv - vec2f(0.5)) * transform.rect.zw;
    let rotation = transform.rotation_viewport.xy;
    let point = transform.rect.xy + vec2f(local.x * rotation.x - local.y * rotation.y,
                                         local.x * rotation.y + local.y * rotation.x);
    let clip = point / transform.rotation_viewport.zw * vec2f(2, -2) + vec2f(-1, 1);
    return VertexOutput(vec4f(clip, 0, 1), uv);
}

@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(pixels, linear_clamp, input.uv);
    return vec4f(color.rgb, color.a * transform.opacity.x);
}
)";

constexpr auto boxSource = R"(
struct Box {
    center_size: vec4f,
    color: vec4f,
}
struct Boxes {
    camera: vec4f,
    instances: array<Box>,
}
struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) color: vec4f,
}
@group(0) @binding(0) var<storage, read> boxes: Boxes;

@vertex fn vs_main(@builtin(vertex_index) vertex: u32,
                   @builtin(instance_index) index: u32) -> VertexOutput {
    let corners = array<vec3f, 8>(vec3f(-.5, -.5, -.5), vec3f(.5, -.5, -.5),
        vec3f(.5, .5, -.5), vec3f(-.5, .5, -.5), vec3f(-.5, -.5, .5),
        vec3f(.5, -.5, .5), vec3f(.5, .5, .5), vec3f(-.5, .5, .5));
    let triangles = array<u32, 36>(0, 1, 2, 0, 2, 3, 5, 4, 7, 5, 7, 6,
        4, 0, 3, 4, 3, 7, 1, 5, 6, 1, 6, 2, 3, 2, 6, 3, 6, 7, 4, 5, 1, 4, 1, 0);
    let box = boxes.instances[index];
    let point = box.center_size.xyz + corners[triangles[vertex]] * box.center_size.w;
    // The camera faces positive Z. WebGPU clip depth spans zero to W.
    let near = 0.1;
    let far = 32.0;
    let depth = (point.z - near) * (far / (far - near));
    return VertexOutput(vec4f(point.x * boxes.camera.x, point.y, depth, point.z), box.color);
}

@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4f {
    return input.color;
}
)";

std::string message(wgpu::StringView value) {
    return value.data ? std::string(std::string_view(value)) : std::string();
}

void wait(wgpu::Instance instance, wgpu::Future future, Clock::time_point deadline, const char* operation) {
    const auto remaining = std::chrono::duration_cast<std::chrono::nanoseconds>(deadline - Clock::now()).count();
    if (instance.WaitAny(future, std::max<int64_t>(0, remaining)) != wgpu::WaitStatus::Success)
        throw std::runtime_error(std::string(operation) + " did not complete");
}

// Pop all scopes even on an exception. Dawn may deliver a callback after a
// timed wait fails, so callback state stays alive until Dawn releases it.
class ErrorScopes {
public:
    explicit ErrorScopes(wgpu::Device device) : device(device) {
        for (size_t index = 0; index < filters.size(); ++index) {
            results[index] = std::make_shared<Result>();
            callbacks[index] = std::make_unique<std::shared_ptr<Result>>(results[index]);
        }
        for (const auto filter : filters) device.PushErrorScope(filter);
    }

    ~ErrorScopes() { pop(); }

    void check(wgpu::Instance instance, Clock::time_point deadline, const char* operation) {
        pop();
        for (const auto future : futures) wait(instance, future, deadline, operation);
        for (const auto& result : results) {
            if (result->ok) continue;
            const auto detail = result->detail.data();
            throw std::runtime_error(std::string(operation) + (detail[0] ? ": " + std::string(detail) : " failed"));
        }
    }

private:
    struct Result {
        bool ok = false;
        std::array<char, 192> detail{};
    };
    static constexpr std::array filters{
        wgpu::ErrorFilter::Internal, wgpu::ErrorFilter::OutOfMemory, wgpu::ErrorFilter::Validation};
    wgpu::Device device;
    std::array<std::shared_ptr<Result>, filters.size()> results;
    std::array<std::unique_ptr<std::shared_ptr<Result>>, filters.size()> callbacks;
    std::array<wgpu::Future, filters.size()> futures{};

    void pop() noexcept {
        if (!callbacks[0]) return;
        for (size_t index = filters.size(); index-- > 0;) {
            futures[index] = device.PopErrorScope(waitOnly,
                [](wgpu::PopErrorScopeStatus status, wgpu::ErrorType type, wgpu::StringView detail,
                   std::shared_ptr<Result>* userdata) {
                    std::unique_ptr<std::shared_ptr<Result>> owner(userdata);
                    auto& result = **owner;
                    result.ok = status == wgpu::PopErrorScopeStatus::Success && type == wgpu::ErrorType::NoError;
                    if (!result.ok && detail.data) {
                        const auto value = std::string_view(detail);
                        auto length = std::min(value.size(), result.detail.size() - 1);
                        if (length < value.size()) {
                            // Keep the diagnostic valid UTF-8 for the JSON receipt.
                            while (length && (static_cast<unsigned char>(value[length]) & 0xc0) == 0x80) --length;
                        }
                        std::copy_n(value.data(), length, result.detail.data());
                    }
                }, callbacks[index].release());
        }
    }
};

template <typename Handle>
struct Creation {
    Handle handle;
    std::string detail;
};

wgpu::Future requestPipeline(wgpu::Device device, const wgpu::RenderPipelineDescriptor& descriptor,
                            std::shared_ptr<Creation<wgpu::RenderPipeline>>& result) {
    result = std::make_shared<Creation<wgpu::RenderPipeline>>();
    return device.CreateRenderPipelineAsync(&descriptor, waitOnly,
        [result](wgpu::CreatePipelineAsyncStatus status, wgpu::RenderPipeline handle, wgpu::StringView detail) {
            if (status == wgpu::CreatePipelineAsyncStatus::Success) result->handle = std::move(handle);
            else result->detail = message(detail);
        });
}

using Window = std::unique_ptr<GLFWwindow, decltype(&glfwDestroyWindow)>;

Window createWindow(int width, int height, const std::string& title) {
    glfwDefaultWindowHints();
    glfwWindowHint(GLFW_CLIENT_API, GLFW_NO_API);
    glfwWindowHint(GLFW_VISIBLE, GLFW_FALSE);
    glfwWindowHint(GLFW_RESIZABLE, GLFW_FALSE);
    Window window(glfwCreateWindow(width, height, title.c_str(), nullptr, nullptr),
                  glfwDestroyWindow);
    glfwDefaultWindowHints();
    if (!window) throw std::runtime_error("Could not create the WebGPU preview window");
    return window;
}

Window createWindow(GLFWwindow* outgoing) {
    int x, y, width, height;
    glfwGetWindowPos(outgoing, &x, &y);
    glfwGetWindowSize(outgoing, &width, &height);
    auto window = createWindow(width, height, "VOSC Draft Preview (WebGPU)");
    glfwSetWindowPos(window.get(), x, y);
    return window;
}

wgpu::Surface createSurface(wgpu::Instance instance, GLFWwindow* window) {
    wgpu::SurfaceDescriptor descriptor;
#ifdef __APPLE__
    wgpu::SurfaceSourceMetalLayer source;
    source.layer = voscM1MetalLayer(glfwGetCocoaWindow(window));
    if (!source.layer) throw std::runtime_error("Could not create the Cocoa Metal layer");
#elif defined(__linux__)
    wgpu::SurfaceSourceXlibWindow source;
    source.display = glfwGetX11Display();
    source.window = glfwGetX11Window(window);
    if (!source.display || !source.window) throw std::runtime_error("The Linux WebGPU preview requires X11");
#endif
    descriptor.nextInChain = &source;
    return instance.CreateSurface(&descriptor);
}

wgpu::ShaderModule shaderModule(wgpu::Device device, std::string_view code) {
    wgpu::ShaderSourceWGSL source;
    source.code = code;
    wgpu::ShaderModuleDescriptor descriptor;
    descriptor.nextInChain = &source;
    return device.CreateShaderModule(&descriptor);
}

struct FrameReadback {
    uint32_t width, height, stride;
    wgpu::TextureFormat format;
    wgpu::Buffer buffer;
    wgpu::Future future{};
    std::shared_ptr<bool> mapped;
};

FrameReadback submitFrameReadback(wgpu::Device device, wgpu::Queue queue, wgpu::Texture image,
                                  wgpu::TextureFormat format, uint32_t width, uint32_t height,
                                  wgpu::Buffer buffer = {}) {
    if (!image || !width || !height || uint64_t(width) * height > 1024 * 1024)
        throw std::runtime_error("A bounded accepted WebGPU frame is required");
    const uint32_t stride = (width * 4 + bytesPerRow - 1) & ~(bytesPerRow - 1);
    wgpu::BufferDescriptor descriptor;
    descriptor.size = static_cast<uint64_t>(stride) * height;
    descriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead;
    if (!buffer) buffer = device.CreateBuffer(&descriptor);
    auto encoder = device.CreateCommandEncoder();
    wgpu::TexelCopyTextureInfo from;
    from.texture = image;
    wgpu::TexelCopyBufferInfo to;
    to.buffer = buffer;
    to.layout.bytesPerRow = stride;
    const wgpu::Extent3D size{width, height, 1};
    encoder.CopyTextureToBuffer(&from, &to, &size);
    auto commands = encoder.Finish();
    queue.Submit(1, &commands);
    auto mapped = std::make_shared<bool>(false);
    auto map = buffer.MapAsync(wgpu::MapMode::Read, 0, descriptor.size, waitOnly,
        [mapped](wgpu::MapAsyncStatus status, wgpu::StringView) { *mapped = status == wgpu::MapAsyncStatus::Success; });
    return {width, height, stride, format, std::move(buffer), map, std::move(mapped)};
}

M1Preview::ReadbackPixels takeFrameReadback(const FrameReadback& readback) {
    if (!*readback.mapped) throw std::runtime_error("Could not map the WebGPU frame");
    const uint32_t rowBytes = readback.width * 4;
    std::vector<uint8_t> rgba(static_cast<size_t>(rowBytes) * readback.height);
    const auto* mapped = static_cast<const uint8_t*>(readback.buffer.GetConstMappedRange());
    if (!mapped) {
        readback.buffer.Unmap();
        throw std::runtime_error("Could not read the mapped WebGPU frame");
    }
    if (rowBytes == readback.stride) std::memcpy(rgba.data(), mapped, rgba.size());
    else for (uint32_t y = 0; y < readback.height; ++y)
        std::memcpy(rgba.data() + static_cast<size_t>(rowBytes) * y,
                    mapped + static_cast<size_t>(readback.stride) * y, rowBytes);
    readback.buffer.Unmap();
    if (readback.format == wgpu::TextureFormat::BGRA8Unorm)
        for (size_t offset = 0; offset < rgba.size(); offset += 4)
            std::swap(rgba[offset], rgba[offset + 2]);
    return {readback.width, readback.height, std::move(rgba)};
}

} // namespace

struct M1Preview::State {
    explicit State(Window window) : window(std::move(window)) {}
    enum class Preparation { idle, adapter, device, pipeline, layers, ready };
    Window window;
    Clock::time_point started = Clock::now();
    wgpu::Instance instance;
    wgpu::Surface surface;
    wgpu::BackendType nativeBackend;
    wgpu::Adapter adapter;
    wgpu::Device device;
    wgpu::TextureFormat format = wgpu::TextureFormat::Undefined;
    wgpu::RenderPipeline pipeline;
    wgpu::Texture image;
    wgpu::Texture nextImage;
    wgpu::Texture candidateInput;
    wgpu::Texture candidateImage;
    wgpu::Queue queue;
    wgpu::Buffer uniformBuffer;
    // At most one idle or submitted live buffer belongs to this fixed-size target.
    wgpu::Buffer idleLiveBuffer;
    struct LiveReadback {
        FrameReadback transfer;
        bool quarantined = false;
        wgpu::Future queueDrain{};
        std::shared_ptr<bool> queueDrained;
    };
    std::optional<LiveReadback> liveReadback;
    bool drainLiveReadback(Clock::time_point deadline);
#ifdef VOSC_RECOVERY_TESTING
    bool rejectLiveCopy = false;
    bool delayLiveRetirement = false;
#endif
    struct Bindings {
        wgpu::BindGroup group;
        wgpu::BindGroup nextGroup;
        wgpu::PipelineLayout layout;
        wgpu::Buffer controlBuffer;
        wgpu::Buffer frameBuffer;
        std::vector<ControlLane> controls;
        std::optional<float> fixedTime;
    };
    struct LayerPass {
        struct Boxes {
            wgpu::Texture depth;
            wgpu::BindGroup group;
            uint32_t count;
        };
        wgpu::Texture output;
        wgpu::Texture previous;
        wgpu::BindGroup group;
        wgpu::BindGroup previousGroup;
        Bindings shaderBindings;
        std::shared_ptr<Creation<wgpu::RenderPipeline>> shaderProgram;
        std::optional<wgpu::Future> future;
        std::optional<Boxes> boxes;
        size_t blend;
        LayerFeedback feedback = LayerFeedback::none;
    };
    struct Composition {
        std::vector<LayerPass> layers;
        std::array<std::shared_ptr<Creation<wgpu::RenderPipeline>>, 3> mixers{};
        std::array<std::optional<wgpu::Future>, 3> futures{};
        std::shared_ptr<Creation<wgpu::RenderPipeline>> boxesProgram;
        std::optional<wgpu::Future> boxesFuture;
        std::optional<float> fixedTime;
        uint64_t step = 0;
    };
    Bindings frameBindings;
    Bindings activeBindings;
    Bindings candidateBindings;
    std::vector<ControlLane> candidateControls;
    std::optional<std::vector<ControlLane>> stagedControls;
    std::optional<Frame> candidateFrame;
    std::optional<Frame> controlFrame;
    std::string entryPoint;
    std::optional<float> candidateTime;
    bool candidateFeedback = false;
    std::vector<Layer> layerSources;
    std::unique_ptr<Composition> candidateComposition;
    std::unique_ptr<Composition> activeComposition;
    bool indeterminate = false;
    bool closed = false;
    uint64_t feedbackStep = 0;
    wgpu::ShaderModule vertex;
    Preparation phase = Preparation::idle;
    bool abandoned = false;
    std::string source;
    wgpu::Future future;
    std::shared_ptr<Creation<wgpu::Adapter>> selected;
    std::shared_ptr<Creation<wgpu::Device>> opened;
    std::shared_ptr<Creation<wgpu::RenderPipeline>> compiled;

    struct Publication {
        PublicationOwner owner;
        uint64_t inputStep, outputStep;
    };
#ifdef VOSC_RECOVERY_TESTING
    PublicationTrace trace;
    WGPUTexture surfaceAcquisition = nullptr;
    uint64_t acquisitionSequence = 0;
#endif

    void configure(uint32_t& width, uint32_t& height);
    Bindings makeBindings(const std::vector<ControlLane>& controls,
                          const wgpu::Texture& history = {}, const wgpu::Texture& next = {},
                          const wgpu::Buffer& layerFrame = {}, const wgpu::Sampler& sampler = {});
    void startPreparation(uint32_t width, uint32_t height);
    void compileLayers(uint32_t width, uint32_t height);
    bool pollLayers();
    void renderLayers(wgpu::CommandEncoder encoder, const Composition& composition,
                      const wgpu::Texture& target, float time);
    static void acceptLayers(Composition& composition);
    static uint64_t nextLayerStep(const Composition& composition);
    void writeControls(const Bindings& bindings, const std::vector<ControlLane>& controls);
    void compile(uint32_t width, uint32_t height);
    void cancelPreparation() noexcept;
    void clearCandidate() noexcept;
    void swapHistory() noexcept;
    float frameTime(const Bindings& bindings) const;
    wgpu::Texture makeImage(uint32_t width, uint32_t height, bool history) const;
    wgpu::Texture makeLayerImage(uint32_t width, uint32_t height, wgpu::TextureUsage usage) const;
    wgpu::RenderPassEncoder beginImagePass(wgpu::CommandEncoder encoder, const wgpu::Texture& target,
                                           wgpu::Color clear = {0, 0, 0, 0});
    void render(wgpu::CommandEncoder encoder, const wgpu::RenderPipeline& program,
                const Bindings& bindings, const wgpu::Texture& target, float time);
    std::array<Pixel, 4> renderAndRead(const wgpu::RenderPipeline& program, const Bindings& bindings,
                                     wgpu::Texture& target, uint32_t width, uint32_t height,
                                     float time, Clock::time_point deadline,
                                     const wgpu::Texture& seed = {}, const std::vector<ControlLane>* values = nullptr,
                                     const Composition* composition = nullptr);
    void gpuDone(Clock::time_point deadline, const char* operation);
    bool deviceLost() const;
    void markClosed();
    void readExtent(uint32_t& width, uint32_t& height) const;
    wgpu::Texture acquireSurface();
    void copyToSurface(wgpu::CommandEncoder encoder, const wgpu::Texture& target, const wgpu::Texture& drawable);
    void publishFrame(const wgpu::Texture& target, Publication publication, Clock::time_point deadline,
                      bool rejectLate = false, bool failAfterPresent = false, std::optional<float> renderTime = {});
    void record(Publication publication, PublicationEvent event, uint64_t acquisition = 0) noexcept;
};

M1Preview::M1Preview(GLFWwindow* outgoing) : M1Preview(std::make_unique<State>(createWindow(outgoing))) {}

M1Preview::M1Preview(int width, int height, const std::string& title)
    : M1Preview(std::make_unique<State>(createWindow(width, height, title))) {}

M1Preview::M1Preview(uint32_t width, uint32_t height)
    : M1Preview(std::make_unique<State>(Window{nullptr, glfwDestroyWindow})) {
    if (width < 2 || height < 2) throw std::invalid_argument("Invalid WebGPU Editor target extent");
    this->width = width;
    this->height = height;
}

M1Preview::M1Preview(std::unique_ptr<State> previewState) : state(std::move(previewState)) {
    auto& gpu = *state;
    const auto timedWait = wgpu::InstanceFeatureName::TimedWaitAny;
    wgpu::InstanceDescriptor instanceDescriptor;
    instanceDescriptor.requiredFeatureCount = 1;
    instanceDescriptor.requiredFeatures = &timedWait;
    gpu.instance = wgpu::CreateInstance(&instanceDescriptor);
    if (!gpu.instance) throw std::runtime_error("Could not create the Dawn instance");
    if (gpu.window) {
        gpu.surface = createSurface(gpu.instance, gpu.window.get());
        if (!gpu.surface) throw std::runtime_error("Could not create the WebGPU preview surface");
    }
#ifdef __APPLE__
    gpu.nativeBackend = wgpu::BackendType::Metal;
#else
    gpu.nativeBackend = wgpu::BackendType::Vulkan;
#endif
}

bool M1Preview::prepare(const std::string& fragment, std::string entryPoint,
                        const std::vector<ControlLane>& controls, std::optional<float> fixedTime,
                        bool selfFeedback) {
    auto& gpu = *state;
    if (gpu.indeterminate) throw std::runtime_error("WebGPU preview state was lost");
    if (gpu.phase != State::Preparation::idle) return false;
    gpu.source = fragment;
    gpu.entryPoint = std::move(entryPoint);
    gpu.candidateControls = controls;
    gpu.candidateTime = fixedTime;
    gpu.candidateFeedback = selfFeedback;
    gpu.startPreparation(width, height);
    return true;
}

void M1Preview::validateLayers(const std::vector<Layer>& layers, uint32_t width, uint32_t height) {
    constexpr uint32_t maxSide = 4096;
    constexpr uint64_t maxPixels = 16'000'000;
    constexpr size_t maxShaderBytes = 128 * 1024;
    constexpr float maxPosition = 16384;
    if (layers.empty() || layers.size() > 8 || width < 2 || height < 2 || width > maxSide || height > maxSide)
        throw std::invalid_argument("WebGPU composition requires one to eight layers and a bounded viewport");
    uint64_t pixels = 2ull * width * height;
    bool hasFeedback = false;
    for (const auto& layer : layers) {
        if (!std::all_of(layer.rect.begin(), layer.rect.end(), [](float value) {
                return std::isfinite(value) && std::abs(value) <= maxPosition;
            }) || layer.rect[2] <= 0 || layer.rect[3] <= 0 || !std::isfinite(layer.rotationDegrees) ||
            !std::isfinite(layer.opacity) || layer.opacity < 0 || layer.opacity > 1 ||
            static_cast<size_t>(layer.blend) > static_cast<size_t>(LayerBlend::add))
            throw std::invalid_argument("Invalid WebGPU layer transform or blend");
        std::visit([&](const auto& source) {
            if (!source.width || !source.height || source.width > maxSide || source.height > maxSide)
                throw std::invalid_argument("Invalid WebGPU layer source extent");
            const uint64_t pixelCount = uint64_t(source.width) * source.height;
            pixels += pixelCount;
            if constexpr (std::is_same_v<std::decay_t<decltype(source)>, LayerImage>) {
                if (source.rgba.size() != pixelCount * 4)
                    throw std::invalid_argument("WebGPU image bytes do not match its extent");
            } else if constexpr (std::is_same_v<std::decay_t<decltype(source)>, LayerBoxes>) {
                if (source.instances.empty() || source.instances.size() > 4356)
                    throw std::invalid_argument("WebGPU box layer requires one to 4356 instances");
                for (const auto& box : source.instances) {
                    const auto [x, y, z, size, r, g, b, a] = box;
                    const auto inRange = [](float value, float low, float high) {
                        return value >= low && value <= high;
                    };
                    if (!inRange(x, -16, 16) || !inRange(y, -16, 16) || !inRange(z, 1, 16) ||
                        !(size > 0 && size <= 1.5f) || !inRange(r, 0, 1) || !inRange(g, 0, 1) ||
                        !inRange(b, 0, 1) || a != 1)
                        throw std::invalid_argument("WebGPU box instance is outside the profile bounds");
                }
                pixels += pixelCount;  // Also budget the depth attachment as four bytes per pixel.
            } else {
                if (source.wgsl.empty() || source.wgsl.size() > maxShaderBytes ||
                    source.wgsl.find('\0') != std::string::npos || source.controls.size() > 128 ||
                    !std::all_of(source.controls.begin(), source.controls.end(), [](const auto& lane) {
                        return std::all_of(lane.begin(), lane.end(), [](float value) { return std::isfinite(value); });
                    }))
                    throw std::invalid_argument("Invalid WebGPU layer shader or controls");
                if (source.feedback != LayerFeedback::none) {
                    if (hasFeedback || source.width > 800 || source.height > 600 ||
                        (source.feedback != LayerFeedback::staticOnce && source.feedback != LayerFeedback::continuous))
                        throw std::invalid_argument("WebGPU composition supports one feedback pair up to 800 x 600");
                    hasFeedback = true;
                    pixels += pixelCount;
                }
            }
        }, layer.source);
        if (pixels > maxPixels) throw std::invalid_argument("WebGPU composition exceeds the 64 MB texture budget");
    }
}

bool M1Preview::prepareLayers(std::vector<Layer> layers, std::optional<float> fixedTime) {
    auto& gpu = *state;
    if (gpu.indeterminate) throw std::runtime_error("WebGPU preview state was lost");
    if (gpu.phase != State::Preparation::idle) return false;
    auto backingWidth = width, backingHeight = height;
    gpu.readExtent(backingWidth, backingHeight);
    validateLayers(layers, backingWidth, backingHeight);
    if (fixedTime && !std::isfinite(*fixedTime)) throw std::invalid_argument("Invalid WebGPU composition time");
    gpu.layerSources = std::move(layers);
    gpu.candidateTime = fixedTime;
    gpu.startPreparation(width, height);
    return true;
}

void M1Preview::State::startPreparation(uint32_t width, uint32_t height) {
    if (device) {
        try {
            compile(width, height);
        } catch (...) {
            cancelPreparation();
            throw;
        }
    } else {
        wgpu::RequestAdapterOptions options;
        options.backendType = nativeBackend;
        options.compatibleSurface = surface;
        selected = std::make_shared<Creation<wgpu::Adapter>>();
        future = instance.RequestAdapter(&options, waitOnly,
            [result = selected](wgpu::RequestAdapterStatus status, wgpu::Adapter handle, wgpu::StringView detail) {
                if (status == wgpu::RequestAdapterStatus::Success) result->handle = std::move(handle);
                else result->detail = message(detail);
            });
        phase = Preparation::adapter;
    }
}

bool M1Preview::pollPreparation() {
    auto& gpu = *state;
    using Phase = State::Preparation;
    if (gpu.phase == Phase::ready) return true;
    if (gpu.phase == Phase::layers) {
        try {
            if (!gpu.pollLayers()) return false;
        } catch (...) {
            gpu.clearCandidate();
            throw;
        }
        if (std::exchange(gpu.abandoned, false)) {
            gpu.clearCandidate();
            return false;
        }
        gpu.phase = Phase::ready;
        return true;
    }
    if (gpu.phase == Phase::idle || gpu.instance.WaitAny(gpu.future, 0) != wgpu::WaitStatus::Success)
        return false;
    const auto phase = std::exchange(gpu.phase, Phase::idle);
    if (std::exchange(gpu.abandoned, false)) {
        gpu.selected.reset();
        gpu.opened.reset();
        gpu.clearCandidate();
        return false;
    }
    if (phase == Phase::adapter) {
        auto result = std::move(gpu.selected);
        if (!result->handle) throw std::runtime_error("Dawn adapter request failed: " + result->detail);
        gpu.adapter = std::move(result->handle);
        wgpu::AdapterInfo info;
        if (gpu.adapter.GetInfo(&info) != wgpu::Status::Success || info.backendType != gpu.nativeBackend)
            throw std::runtime_error("Dawn returned an unexpected backend");
        backend = info.backendType == wgpu::BackendType::Metal ? "Metal" : "Vulkan";
        adapter = message(info.device);
        const auto driver = message(info.description);
        if (!driver.empty()) adapter += (adapter.empty() ? "" : " / ") + driver;
        gpu.opened = std::make_shared<Creation<wgpu::Device>>();
        gpu.future = gpu.adapter.RequestDevice(nullptr, waitOnly,
            [result = gpu.opened](wgpu::RequestDeviceStatus status, wgpu::Device handle, wgpu::StringView detail) {
                if (status == wgpu::RequestDeviceStatus::Success) result->handle = std::move(handle);
                else result->detail = message(detail);
            });
        gpu.phase = Phase::device;
    } else if (phase == Phase::device) {
        auto result = std::move(gpu.opened);
        if (!result->handle) throw std::runtime_error("Dawn device request failed: " + result->detail);
        gpu.device = std::move(result->handle);
        try {
            gpu.configure(width, height);
            contextId = ++nextContextId;
        } catch (...) {
            gpu.device = nullptr;
            gpu.clearCandidate();
            throw;
        }
        try {
            gpu.compile(width, height);
        } catch (...) {
            gpu.cancelPreparation();
            throw;
        }
    } else {
        if (!gpu.compiled->handle) {
            auto result = std::move(gpu.compiled);
            gpu.clearCandidate();
            throw std::runtime_error("WGSL pipeline creation failed" +
                (result->detail.empty() ? std::string() : ": " + result->detail));
        }
        gpu.phase = Phase::ready;
    }
    return gpu.phase == Phase::ready;
}

void M1Preview::cancelPreparation() { state->cancelPreparation(); }

void M1Preview::State::cancelPreparation() noexcept {
    source.clear();
    candidateControls.clear();
    if (phase == Preparation::ready || phase == Preparation::idle) {
        clearCandidate();
    } else {
        // Keep pending Dawn operations until their callbacks can be drained.
        abandoned = true;
    }
}

void M1Preview::State::clearCandidate() noexcept {
    compiled.reset();
    candidateFrame.reset();
    candidateBindings = {};
    candidateInput = nullptr;
    candidateImage = nullptr;
    candidateFeedback = false;
    layerSources.clear();
    candidateComposition.reset();
    source.clear();
    candidateControls.clear();
    phase = Preparation::idle;
}

void M1Preview::State::readExtent(uint32_t& width, uint32_t& height) const {
    if (!window) return;
    int backingWidth, backingHeight;
    glfwGetFramebufferSize(window.get(), &backingWidth, &backingHeight);
    width = static_cast<uint32_t>(std::max(backingWidth, 0));
    height = static_cast<uint32_t>(std::max(backingHeight, 0));
}

void M1Preview::State::configure(uint32_t& width, uint32_t& height) {
    queue = device.GetQueue();
    readExtent(width, height);
    if (width < 2 || height < 2) throw std::runtime_error("WebGPU preview has no usable extent");

    format = wgpu::TextureFormat::RGBA8Unorm;
    if (surface) {
        wgpu::SurfaceCapabilities capabilities;
        if (surface.GetCapabilities(adapter, &capabilities) != wgpu::Status::Success ||
            !(capabilities.usages & wgpu::TextureUsage::CopyDst))
            throw std::runtime_error("WebGPU preview surface cannot receive the staged image");
        format = wgpu::TextureFormat::Undefined;
        for (size_t i = 0; i < capabilities.formatCount; ++i) {
            const auto supported = capabilities.formats[i];
            if (supported == wgpu::TextureFormat::BGRA8Unorm || supported == wgpu::TextureFormat::RGBA8Unorm) {
                format = supported;
                break;
            }
        }
        if (format == wgpu::TextureFormat::Undefined)
            throw std::runtime_error("WebGPU preview surface has no linear 8-bit RGBA format");
    }

    wgpu::BufferDescriptor bufferDescriptor;
    bufferDescriptor.size = rendererUniformBytes;
    bufferDescriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::Uniform;
    uniformBuffer = device.CreateBuffer(&bufferDescriptor);

    frameBindings = makeBindings({});
    vertex = shaderModule(device, vertexSource);

    if (!surface) return;
    wgpu::SurfaceConfiguration configuration;
    configuration.device = device;
    configuration.format = format;
    configuration.width = width;
    configuration.height = height;
    configuration.usage = wgpu::TextureUsage::RenderAttachment | wgpu::TextureUsage::CopyDst;
    configuration.presentMode = wgpu::PresentMode::Fifo;
    surface.Configure(&configuration);
}

M1Preview::State::Bindings M1Preview::State::makeBindings(const std::vector<ControlLane>& controls,
                                                         const wgpu::Texture& history, const wgpu::Texture& next,
                                                         const wgpu::Buffer& layerFrame, const wgpu::Sampler& sampler) {
    Bindings bindings;
    bindings.frameBuffer = layerFrame ? layerFrame : uniformBuffer;
    std::array<wgpu::BindGroupLayoutEntry, 4> entries{};
    std::array<wgpu::BindGroupEntry, 4> resources{};
    entries[0].binding = 0;
    entries[0].visibility = wgpu::ShaderStage::Fragment;
    entries[0].buffer.type = wgpu::BufferBindingType::Uniform;
    entries[0].buffer.minBindingSize = rendererUniformBytes;
    resources[0].binding = 0;
    resources[0].buffer = bindings.frameBuffer;
    resources[0].size = rendererUniformBytes;
    if (!controls.empty()) {
        static_assert(sizeof(ControlLane) == 16);
        wgpu::BufferDescriptor descriptor;
        descriptor.size = controls.size() * sizeof(ControlLane);
        descriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::Uniform;
        bindings.controlBuffer = device.CreateBuffer(&descriptor);
        bindings.controls = controls;
        writeControls(bindings, controls);
        entries[1].binding = 1;
        entries[1].visibility = wgpu::ShaderStage::Fragment;
        entries[1].buffer.type = wgpu::BufferBindingType::Uniform;
        entries[1].buffer.minBindingSize = descriptor.size;
        resources[1].binding = 1;
        resources[1].buffer = bindings.controlBuffer;
        resources[1].size = descriptor.size;
    }
    size_t count = controls.empty() ? 1 : 2;
    const size_t historyIndex = count;
    if (history) {
        auto& input = entries[count];
        input.binding = 2;
        input.visibility = wgpu::ShaderStage::Fragment;
        input.texture.sampleType = wgpu::TextureSampleType::Float;
        input.texture.viewDimension = wgpu::TextureViewDimension::e2D;
        resources[count].binding = 2;
        resources[count].textureView = history.CreateView();
        ++count;
    }
    if (sampler) {
        entries[count].binding = 3;
        entries[count].visibility = wgpu::ShaderStage::Fragment;
        entries[count].sampler.type = wgpu::SamplerBindingType::Filtering;
        resources[count].binding = 3;
        resources[count].sampler = sampler;
        ++count;
    }
    wgpu::BindGroupLayoutDescriptor groupLayoutDescriptor;
    groupLayoutDescriptor.entryCount = count;
    groupLayoutDescriptor.entries = entries.data();
    const auto groupLayout = device.CreateBindGroupLayout(&groupLayoutDescriptor);
    wgpu::BindGroupDescriptor bindDescriptor;
    bindDescriptor.layout = groupLayout;
    bindDescriptor.entryCount = count;
    bindDescriptor.entries = resources.data();
    wgpu::PipelineLayoutDescriptor layoutDescriptor;
    layoutDescriptor.bindGroupLayoutCount = 1;
    layoutDescriptor.bindGroupLayouts = &groupLayout;
    bindings.group = device.CreateBindGroup(&bindDescriptor);
    if (history) {
        resources[historyIndex].textureView = next.CreateView();
        bindings.nextGroup = device.CreateBindGroup(&bindDescriptor);
    }
    bindings.layout = device.CreatePipelineLayout(&layoutDescriptor);
    return bindings;
}

void M1Preview::State::writeControls(const Bindings& bindings, const std::vector<ControlLane>& controls) {
    if (bindings.controls.size() != controls.size())
        throw std::invalid_argument("The WebGPU control values do not match the prepared layout");
    if (!controls.empty()) queue.WriteBuffer(bindings.controlBuffer, 0, controls.data(), controls.size() * sizeof(ControlLane));
}

void M1Preview::setPreparedControls(const std::vector<ControlLane>& controls) {
    auto& gpu = *state;
    if (gpu.phase != State::Preparation::ready)
        throw std::runtime_error("There is no prepared WebGPU pipeline");
    if (gpu.candidateComposition) throw std::invalid_argument("WebGPU layer controls belong to the scene");
    if (gpu.candidateBindings.controls.size() != controls.size())
        throw std::invalid_argument("The WebGPU control values do not match the prepared layout");
    auto values = controls;
    if (!values.empty()) {
        ErrorScopes errors(gpu.device);
        gpu.writeControls(gpu.candidateBindings, values);
        errors.check(gpu.instance, Clock::now() + frameTimeout, "WebGPU prepared controls");
    }
    gpu.candidateBindings.controls.swap(values);
}

void M1Preview::State::compile(uint32_t width, uint32_t height) {
    if (!layerSources.empty()) {
        compileLayers(width, height);
        return;
    }
    if (candidateFeedback) {
        ErrorScopes errors(device);
        candidateInput = makeImage(width, height, true);
        candidateImage = makeImage(width, height, true);
        candidateBindings = makeBindings(candidateControls, candidateInput, candidateImage);
        errors.check(instance, Clock::now() + frameTimeout, "WebGPU feedback resource setup");
    } else {
        candidateBindings = candidateControls.empty() ? frameBindings : makeBindings(candidateControls);
        if (!surface) {
            ErrorScopes errors(device);
            candidateInput = makeImage(width, height, false);
            errors.check(instance, Clock::now() + frameTimeout, "WebGPU offscreen backing image");
        }
    }
    candidateBindings.fixedTime = candidateTime;
    candidateControls.clear();
    wgpu::ColorTargetState target;
    target.format = format;
    wgpu::FragmentState fragment;
    {
        ErrorScopes errors(device);
        fragment.module = shaderModule(device, source);
        errors.check(instance, Clock::now() + frameTimeout, "WGSL shader module");
    }
    fragment.entryPoint = std::string_view(entryPoint);
    fragment.targetCount = 1;
    fragment.targets = &target;
    wgpu::RenderPipelineDescriptor descriptor;
    descriptor.layout = candidateBindings.layout;
    descriptor.vertex.module = vertex;
    descriptor.vertex.entryPoint = "vs_main";
    descriptor.fragment = &fragment;
    future = requestPipeline(device, descriptor, compiled);
    source.clear();
    phase = Preparation::pipeline;
}

void M1Preview::State::compileLayers(uint32_t width, uint32_t height) {
    validateLayers(layerSources, width, height);
    candidateComposition = std::make_unique<Composition>();
    auto& composition = *candidateComposition;
    composition.fixedTime = candidateTime;
    composition.layers.reserve(layerSources.size());
    // Own each future before setup can fail so canceled candidates can drain.
    phase = Preparation::layers;
    ErrorScopes errors(device);

    wgpu::SamplerDescriptor samplerDescriptor;
    samplerDescriptor.magFilter = wgpu::FilterMode::Linear;
    samplerDescriptor.minFilter = wgpu::FilterMode::Linear;
    const auto sampler = device.CreateSampler(&samplerDescriptor);
    const auto mixer = shaderModule(device, layerSource);
    std::array<wgpu::BindGroupLayoutEntry, 3> layoutEntries{};
    layoutEntries[0].binding = 0;
    layoutEntries[0].visibility = wgpu::ShaderStage::Vertex | wgpu::ShaderStage::Fragment;
    layoutEntries[0].buffer.type = wgpu::BufferBindingType::Uniform;
    layoutEntries[0].buffer.minBindingSize = 12 * sizeof(float);
    layoutEntries[1].binding = 1;
    layoutEntries[1].visibility = wgpu::ShaderStage::Fragment;
    layoutEntries[1].texture.sampleType = wgpu::TextureSampleType::Float;
    layoutEntries[1].texture.viewDimension = wgpu::TextureViewDimension::e2D;
    layoutEntries[2].binding = 2;
    layoutEntries[2].visibility = wgpu::ShaderStage::Fragment;
    layoutEntries[2].sampler.type = wgpu::SamplerBindingType::Filtering;
    wgpu::BindGroupLayoutDescriptor groupLayoutDescriptor;
    groupLayoutDescriptor.entryCount = layoutEntries.size();
    groupLayoutDescriptor.entries = layoutEntries.data();
    const auto groupLayout = device.CreateBindGroupLayout(&groupLayoutDescriptor);
    wgpu::PipelineLayoutDescriptor pipelineLayoutDescriptor;
    pipelineLayoutDescriptor.bindGroupLayoutCount = 1;
    pipelineLayoutDescriptor.bindGroupLayouts = &groupLayout;
    const auto pipelineLayout = device.CreatePipelineLayout(&pipelineLayoutDescriptor);

    const auto createPipeline = [&](const wgpu::ShaderModule& vertexModule, const wgpu::ShaderModule& fragmentModule,
                                    const wgpu::PipelineLayout& layout, wgpu::TextureFormat targetFormat,
                                    std::shared_ptr<Creation<wgpu::RenderPipeline>>& result,
                                    const wgpu::BlendState* blend = nullptr, const char* entryPoint = "fs_main",
                                    const wgpu::DepthStencilState* depth = nullptr) {
        wgpu::ColorTargetState target;
        target.format = targetFormat;
        target.blend = blend;
        wgpu::FragmentState fragment;
        fragment.module = fragmentModule;
        fragment.entryPoint = entryPoint;
        fragment.targetCount = 1;
        fragment.targets = &target;
        wgpu::RenderPipelineDescriptor descriptor;
        descriptor.vertex.module = vertexModule;
        descriptor.vertex.entryPoint = "vs_main";
        descriptor.fragment = &fragment;
        descriptor.layout = layout;
        descriptor.depthStencil = depth;
        return requestPipeline(device, descriptor, result);
    };

    wgpu::BindGroupLayout boxesLayout;
    for (const auto& layer : layerSources) {
        auto& pass = composition.layers.emplace_back();
        pass.blend = static_cast<size_t>(layer.blend);
        auto& pipeline = composition.mixers[pass.blend];
        if (!pipeline) {
            // Match the OpenGL layer blend factors for all four channels.
            wgpu::BlendState blend;
            blend.color.operation = wgpu::BlendOperation::Add;
            blend.color.srcFactor = wgpu::BlendFactor::SrcAlpha;
            blend.color.dstFactor = layer.blend == LayerBlend::alpha ? wgpu::BlendFactor::OneMinusSrcAlpha
                                                                   : wgpu::BlendFactor::One;
            blend.alpha = blend.color;
            composition.futures[pass.blend] = createPipeline(mixer, mixer, pipelineLayout, format, pipeline,
                layer.blend == LayerBlend::replace ? nullptr : &blend);
        }

        if (const auto* image = std::get_if<LayerImage>(&layer.source)) {
            pass.output = makeLayerImage(image->width, image->height, wgpu::TextureUsage::CopyDst);
            wgpu::TexelCopyTextureInfo destination;
            destination.texture = pass.output;
            wgpu::TexelCopyBufferLayout layout;
            layout.bytesPerRow = image->width * 4;
            layout.rowsPerImage = image->height;
            const wgpu::Extent3D size{image->width, image->height, 1};
            queue.WriteTexture(&destination, image->rgba.data(), image->rgba.size(), &layout, &size);
        } else if (const auto* boxes = std::get_if<LayerBoxes>(&layer.source)) {
            if (!boxesLayout) {
                wgpu::BindGroupLayoutEntry entry;
                entry.binding = 0;
                entry.visibility = wgpu::ShaderStage::Vertex;
                entry.buffer.type = wgpu::BufferBindingType::ReadOnlyStorage;
                entry.buffer.minBindingSize = 12 * sizeof(float);
                wgpu::BindGroupLayoutDescriptor descriptor;
                descriptor.entryCount = 1;
                descriptor.entries = &entry;
                boxesLayout = device.CreateBindGroupLayout(&descriptor);
                wgpu::PipelineLayoutDescriptor layout;
                layout.bindGroupLayoutCount = 1;
                layout.bindGroupLayouts = &boxesLayout;
                wgpu::DepthStencilState depth;
                depth.format = wgpu::TextureFormat::Depth24Plus;
                depth.depthCompare = wgpu::CompareFunction::Less;
                depth.depthWriteEnabled = true;
                const auto program = shaderModule(device, boxSource);
                composition.boxesFuture = createPipeline(program, program, device.CreatePipelineLayout(&layout),
                    wgpu::TextureFormat::RGBA8Unorm, composition.boxesProgram, nullptr, "fs_main", &depth);
            }
            pass.output = makeLayerImage(boxes->width, boxes->height, wgpu::TextureUsage::RenderAttachment);
            wgpu::TextureDescriptor depth;
            depth.format = wgpu::TextureFormat::Depth24Plus;
            depth.size = {boxes->width, boxes->height, 1};
            depth.usage = wgpu::TextureUsage::RenderAttachment;
            const std::array<float, 4> camera{float(boxes->height) / boxes->width, 0, 0, 0};
            const auto instancesBytes = boxes->instances.size() * sizeof(boxes->instances.front());
            wgpu::BufferDescriptor buffer;
            buffer.size = sizeof(camera) + instancesBytes;
            buffer.usage = wgpu::BufferUsage::Storage | wgpu::BufferUsage::CopyDst;
            const auto storage = device.CreateBuffer(&buffer);
            queue.WriteBuffer(storage, 0, camera.data(), sizeof(camera));
            queue.WriteBuffer(storage, sizeof(camera), boxes->instances.data(), instancesBytes);
            wgpu::BindGroupEntry entry;
            entry.binding = 0;
            entry.buffer = storage;
            entry.size = buffer.size;
            wgpu::BindGroupDescriptor bind;
            bind.layout = boxesLayout;
            bind.entryCount = 1;
            bind.entries = &entry;
            pass.boxes.emplace(LayerPass::Boxes{device.CreateTexture(&depth), device.CreateBindGroup(&bind),
                                                static_cast<uint32_t>(boxes->instances.size())});
        } else {
            const auto& shader = std::get<LayerShader>(layer.source);
            pass.feedback = shader.feedback;
            pass.output = makeLayerImage(shader.width, shader.height, wgpu::TextureUsage::RenderAttachment);
            if (pass.feedback != LayerFeedback::none)
                pass.previous = makeLayerImage(shader.width, shader.height, wgpu::TextureUsage::RenderAttachment);
            wgpu::BufferDescriptor frameDescriptor;
            frameDescriptor.size = rendererUniformBytes;
            frameDescriptor.usage = wgpu::BufferUsage::Uniform | wgpu::BufferUsage::CopyDst;
            const auto frame = device.CreateBuffer(&frameDescriptor);
            pass.shaderBindings = makeBindings(shader.controls, pass.previous, pass.output, frame,
                                                pass.previous ? sampler : wgpu::Sampler{});
            pass.future = createPipeline(vertex, shaderModule(device, shader.wgsl), pass.shaderBindings.layout,
                wgpu::TextureFormat::RGBA8Unorm, pass.shaderProgram, nullptr, shader.translated ? "main" : "fs_main");
        }

        const auto angle = std::remainder(layer.rotationDegrees, 360.f) * std::numbers::pi_v<float> / 180.f;
        const auto [x, y, w, h] = layer.rect;
        const std::array<float, 12> transform{x + w * .5f, y + h * .5f, w, h, std::cos(angle), std::sin(angle),
            static_cast<float>(width), static_cast<float>(height), layer.opacity, 0, 0, 0};
        wgpu::BufferDescriptor transformDescriptor;
        transformDescriptor.size = sizeof(transform);
        transformDescriptor.usage = wgpu::BufferUsage::Uniform | wgpu::BufferUsage::CopyDst;
        const auto transformBuffer = device.CreateBuffer(&transformDescriptor);
        queue.WriteBuffer(transformBuffer, 0, transform.data(), sizeof(transform));
        std::array<wgpu::BindGroupEntry, 3> resources{};
        resources[0].binding = 0;
        resources[0].buffer = transformBuffer;
        resources[0].size = sizeof(transform);
        resources[1].binding = 1;
        resources[1].textureView = pass.output.CreateView();
        resources[2].binding = 2;
        resources[2].sampler = sampler;
        wgpu::BindGroupDescriptor bindDescriptor;
        bindDescriptor.layout = groupLayout;
        bindDescriptor.entryCount = resources.size();
        bindDescriptor.entries = resources.data();
        pass.group = device.CreateBindGroup(&bindDescriptor);
        if (pass.previous) {
            resources[1].textureView = pass.previous.CreateView();
            pass.previousGroup = device.CreateBindGroup(&bindDescriptor);
        }
    }
    candidateInput = makeImage(width, height, false);
    errors.check(instance, Clock::now() + frameTimeout, "WebGPU layer resource setup");
    layerSources.clear();
}

bool M1Preview::State::pollLayers() {
    auto& composition = *candidateComposition;
    const auto poll = [&](std::optional<wgpu::Future>& pending) {
        if (!pending) return true;
        if (instance.WaitAny(*pending, 0) != wgpu::WaitStatus::Success) return false;
        pending.reset();
        return true;
    };
    for (auto& pending : composition.futures)
        if (!poll(pending)) return false;
    if (!poll(composition.boxesFuture)) return false;
    for (auto& pass : composition.layers)
        if (!poll(pass.future)) return false;
    if (abandoned) return true;
    if (composition.boxesProgram && !composition.boxesProgram->handle)
        throw std::runtime_error("WebGPU box layer pipeline failed: " + composition.boxesProgram->detail);
    for (const auto& pipeline : composition.mixers)
        if (pipeline && !pipeline->handle) throw std::runtime_error("WebGPU layer mixer pipeline failed: " + pipeline->detail);
    for (const auto& pass : composition.layers)
        if (pass.shaderProgram && !pass.shaderProgram->handle)
            throw std::runtime_error("WebGPU layer shader pipeline failed: " + pass.shaderProgram->detail);
    return true;
}

void M1Preview::State::renderLayers(wgpu::CommandEncoder encoder, const Composition& composition,
                                    const wgpu::Texture& target, float time) {
    for (const auto& layer : composition.layers) {
        if (layer.boxes) {
            wgpu::RenderPassColorAttachment color;
            color.view = layer.output.CreateView();
            color.loadOp = wgpu::LoadOp::Clear;
            color.storeOp = wgpu::StoreOp::Store;
            wgpu::RenderPassDepthStencilAttachment depth;
            depth.view = layer.boxes->depth.CreateView();
            depth.depthLoadOp = wgpu::LoadOp::Clear;
            depth.depthStoreOp = wgpu::StoreOp::Discard;
            depth.depthClearValue = 1;
            wgpu::RenderPassDescriptor descriptor;
            descriptor.colorAttachmentCount = 1;
            descriptor.colorAttachments = &color;
            descriptor.depthStencilAttachment = &depth;
            const auto pass = encoder.BeginRenderPass(&descriptor);
            pass.SetPipeline(composition.boxesProgram->handle);
            pass.SetBindGroup(0, layer.boxes->group);
            pass.Draw(36, layer.boxes->count);
            pass.End();
        }
        if (!layer.shaderProgram || (layer.feedback == LayerFeedback::staticOnce && composition.step)) continue;
        if (layer.previous && !composition.step) beginImagePass(encoder, layer.previous, {1, 1, 1, 1}).End();
        render(encoder, layer.shaderProgram->handle, layer.shaderBindings, layer.output, time);
    }
    const auto pass = beginImagePass(encoder, target);
    for (const auto& layer : composition.layers) {
        const bool retained = layer.feedback == LayerFeedback::staticOnce && composition.step;
        pass.SetPipeline(composition.mixers[layer.blend]->handle);
        pass.SetBindGroup(0, retained ? layer.previousGroup : layer.group);
        pass.Draw(6);
    }
    pass.End();
}

uint64_t M1Preview::State::nextLayerStep(const Composition& composition) {
    for (const auto& pass : composition.layers) {
        if (pass.feedback == LayerFeedback::continuous ||
            (pass.feedback == LayerFeedback::staticOnce && !composition.step)) return composition.step + 1;
    }
    return composition.step;
}

void M1Preview::State::acceptLayers(Composition& composition) {
    const auto step = nextLayerStep(composition);
    if (step == composition.step) return;
    for (auto& pass : composition.layers) {
        if (!pass.previous) continue;
        std::swap(pass.output, pass.previous);
        std::swap(pass.group, pass.previousGroup);
        std::swap(pass.shaderBindings.group, pass.shaderBindings.nextGroup);
        break;
    }
    composition.step = step;
}

M1Preview::M1Preview(GLFWwindow* outgoing, const std::string& fragment) : M1Preview(outgoing) {
    const auto deadline = Clock::now() + frameTimeout;
    prepare(fragment);
    while (state->phase != State::Preparation::ready) {
        wait(state->instance, state->future, deadline, "Dawn preparation");
        pollPreparation();
    }
    presentPrepared();
}

wgpu::Texture M1Preview::State::makeImage(uint32_t width, uint32_t height, bool history) const {
    wgpu::TextureDescriptor descriptor;
    descriptor.format = format;
    descriptor.size = {width, height, 1};
    descriptor.usage = wgpu::TextureUsage::RenderAttachment | wgpu::TextureUsage::CopySrc;
    if (history) descriptor.usage |= wgpu::TextureUsage::TextureBinding;
    return device.CreateTexture(&descriptor);
}

wgpu::Texture M1Preview::State::makeLayerImage(uint32_t width, uint32_t height, wgpu::TextureUsage usage) const {
    wgpu::TextureDescriptor descriptor;
    descriptor.format = wgpu::TextureFormat::RGBA8Unorm;
    descriptor.size = {width, height, 1};
    descriptor.usage = wgpu::TextureUsage::TextureBinding | usage;
    return device.CreateTexture(&descriptor);
}

wgpu::RenderPassEncoder M1Preview::State::beginImagePass(wgpu::CommandEncoder encoder,
                                                        const wgpu::Texture& target, wgpu::Color clear) {
    wgpu::RenderPassColorAttachment color;
    color.view = target.CreateView();
    color.loadOp = wgpu::LoadOp::Clear;
    color.storeOp = wgpu::StoreOp::Store;
    color.clearValue = clear;
    wgpu::RenderPassDescriptor descriptor;
    descriptor.colorAttachmentCount = 1;
    descriptor.colorAttachments = &color;
    return encoder.BeginRenderPass(&descriptor);
}

std::array<M1Preview::Pixel, 4> M1Preview::State::renderAndRead(
        const wgpu::RenderPipeline& program, const Bindings& bindings, wgpu::Texture& target,
        uint32_t width, uint32_t height, float time, Clock::time_point deadline,
        const wgpu::Texture& seed, const std::vector<ControlLane>* values, const Composition* composition) {
    ErrorScopes errors(device);
    if (!target) target = makeImage(width, height, false);
    if (values) writeControls(bindings, *values);
    // Sample the same GPU image that the candidate would publish.
    std::array<Pixel, 4> samples{{{width / 4, height / 4, {}}, {3 * width / 4, height / 4, {}},
                                  {width / 4, 3 * height / 4, {}}, {3 * width / 4, 3 * height / 4, {}}}};
    wgpu::BufferDescriptor readbackDescriptor;
    readbackDescriptor.size = bytesPerRow * samples.size();
    readbackDescriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead;
    auto readback = device.CreateBuffer(&readbackDescriptor);
    auto encoder = device.CreateCommandEncoder();
    if (seed) beginImagePass(encoder, seed).End();
    if (composition) renderLayers(encoder, *composition, target, time);
    else render(encoder, program, bindings, target, time);
    const wgpu::Extent3D onePixel{1, 1, 1};
    for (size_t i = 0; i < samples.size(); ++i) {
        wgpu::TexelCopyTextureInfo from;
        from.texture = target;
        from.origin = {samples[i].x, samples[i].y, 0};
        wgpu::TexelCopyBufferInfo to;
        to.buffer = readback;
        to.layout.offset = i * bytesPerRow;
        to.layout.bytesPerRow = bytesPerRow;
        encoder.CopyTextureToBuffer(&from, &to, &onePixel);
    }
    auto commands = encoder.Finish();
    queue.Submit(1, &commands);
    errors.check(instance, deadline, "WebGPU staged render");
    auto mapped = std::make_shared<bool>(false);
    auto map = readback.MapAsync(wgpu::MapMode::Read, 0, readbackDescriptor.size, waitOnly,
        [mapped](wgpu::MapAsyncStatus status, wgpu::StringView) { *mapped = status == wgpu::MapAsyncStatus::Success; });
    wait(instance, map, deadline, "WebGPU readback");
    if (!*mapped) throw std::runtime_error("Could not map the staged WebGPU image");
    for (size_t i = 0; i < samples.size(); ++i) {
        auto& rgba = samples[i].rgba;
        if (readback.ReadMappedRange(i * bytesPerRow, rgba.data(), rgba.size()) != wgpu::Status::Success)
            throw std::runtime_error("Could not read the staged WebGPU pixel");
        if (format == wgpu::TextureFormat::BGRA8Unorm) std::swap(rgba[0], rgba[2]);
    }
    readback.Unmap();
    return samples;
}

M1Preview::Frame M1Preview::stagePrepared() {
    auto& gpu = *state;
    if (gpu.phase != State::Preparation::ready || gpu.candidateFrame)
        throw std::runtime_error("There is no unstaged WebGPU pipeline");
    if (shouldClose()) throw std::runtime_error("WebGPU preview window closed");
    if (deviceLost() || gpu.indeterminate) throw std::runtime_error("WebGPU preview state was lost");
    const auto deadline = Clock::now() + frameTimeout;
    const auto* composition = gpu.candidateComposition.get();
    const float time = composition && composition->fixedTime ? *composition->fixedTime : gpu.frameTime(gpu.candidateBindings);
    const auto samples = gpu.renderAndRead(composition ? wgpu::RenderPipeline{} : gpu.compiled->handle,
        gpu.candidateBindings, gpu.candidateImage, width, height, time, deadline,
        gpu.candidateFeedback ? gpu.candidateInput : wgpu::Texture{}, nullptr, composition);
    const auto step = composition ? State::nextLayerStep(*composition) : (gpu.candidateFeedback ? 1u : 0u);
    gpu.record({PublicationOwner::candidate, 0, step}, PublicationEvent::render_complete);
    return gpu.candidateFrame.emplace(Frame{samples, time});
}

void M1Preview::publishPrepared(bool rejectFrame, bool rejectLate, bool failAfterPresent) {
    auto& gpu = *state;
    if (!gpu.candidateFrame) throw std::runtime_error("There is no staged WebGPU frame");
    const auto* composition = gpu.candidateComposition.get();
    const auto step = composition ? State::nextLayerStep(*composition) : (gpu.candidateFeedback ? 1u : 0u);
    const State::Publication publication{PublicationOwner::candidate, 0, step};
#ifdef VOSC_RECOVERY_TESTING
    if (rejectFrame) {
        gpu.record(publication, PublicationEvent::injected_early);
        throw std::runtime_error("Injected WebGPU first-frame failure");
    }
#else
    (void)rejectFrame;
#endif
#ifdef __APPLE__
    // Cocoa needs a visible window for its first drawable. Keep the old
    // window visible until presentation succeeds.
    if (!frames && gpu.window) glfwShowWindow(gpu.window.get());
#endif
    try {
        gpu.publishFrame(gpu.candidateImage, publication, Clock::now() + frameTimeout, rejectLate, failAfterPresent);
    } catch (...) {
        if (!frames && gpu.window) glfwHideWindow(gpu.window.get());
        throw;
    }
#ifndef __APPLE__
    if (!frames && gpu.window) glfwShowWindow(gpu.window.get());
#endif
    gpu.activeComposition = std::move(gpu.candidateComposition);
    if (gpu.activeComposition) {
        State::acceptLayers(*gpu.activeComposition);
        gpu.pipeline = nullptr;
    } else {
        gpu.pipeline = std::move(gpu.compiled->handle);
    }
    gpu.activeBindings = std::move(gpu.candidateBindings);
    gpu.image = std::move(gpu.candidateImage);
    gpu.nextImage = std::move(gpu.candidateInput);
    if (gpu.candidateFeedback && !gpu.activeComposition) std::swap(gpu.activeBindings.group, gpu.activeBindings.nextGroup);
    gpu.feedbackStep = publication.outputStep;
    pixels = gpu.candidateFrame->pixels;
    presentedTime = gpu.candidateFrame->time;
    ++frames;
    gpu.clearCandidate();
    gpu.record(publication, PublicationEvent::accepted);
}

void M1Preview::presentPrepared(bool rejectFrame) {
    stagePrepared();
    publishPrepared(rejectFrame);
}

M1Preview::Frame M1Preview::stageControls(const std::vector<ControlLane>& controls) {
    auto& gpu = *state;
    if (shouldClose()) throw std::runtime_error("WebGPU preview window closed");
    if (deviceLost() || gpu.indeterminate) throw std::runtime_error("WebGPU preview state was lost");
    if (gpu.stagedControls) throw std::runtime_error("A WebGPU control update is already staged");
    if (gpu.activeComposition) throw std::invalid_argument("WebGPU layer controls belong to the scene");
    if (gpu.activeBindings.controls.size() != controls.size())
        throw std::invalid_argument("The WebGPU control values do not match the active layout");
    gpu.stagedControls.emplace(controls);
    const auto deadline = Clock::now() + frameTimeout;
    const float time = gpu.frameTime(gpu.activeBindings);
    gpu.instance.ProcessEvents();
    const auto samples = gpu.renderAndRead(gpu.pipeline, gpu.activeBindings, gpu.nextImage,
                                          width, height, time, deadline, {}, &*gpu.stagedControls);
    gpu.controlFrame = Frame{samples, time};
    gpu.record({PublicationOwner::next, gpu.feedbackStep, gpu.feedbackStep ? gpu.feedbackStep + 1 : 0},
               PublicationEvent::render_complete);
    return *gpu.controlFrame;
}

void M1Preview::publishControls(bool rejectLate, bool failAfterPresent) {
    auto& gpu = *state;
    if (!gpu.controlFrame) throw std::runtime_error("There is no staged WebGPU control update");
    const State::Publication publication{PublicationOwner::next, gpu.feedbackStep,
                                         gpu.feedbackStep ? gpu.feedbackStep + 1 : 0};
    gpu.publishFrame(gpu.nextImage, publication, Clock::now() + frameTimeout, rejectLate, failAfterPresent);
    gpu.swapHistory();
    gpu.activeBindings.controls.swap(*gpu.stagedControls);
    gpu.stagedControls.reset();
    pixels = gpu.controlFrame->pixels;
    presentedTime = gpu.controlFrame->time;
    gpu.controlFrame.reset();
    ++frames;
    gpu.record(publication, PublicationEvent::accepted);
}

void M1Preview::discardStagedControls() {
    auto& gpu = *state;
    if (!gpu.stagedControls) return;
    gpu.stagedControls.reset();
    gpu.controlFrame.reset();
    if (!gpu.feedbackStep && gpu.surface) gpu.nextImage = nullptr;
    if (gpu.indeterminate || deviceLost() || gpu.activeBindings.controls.empty()) return;
    try {
        ErrorScopes errors(gpu.device);
        const auto deadline = Clock::now() + frameTimeout;
        gpu.writeControls(gpu.activeBindings, gpu.activeBindings.controls);
        errors.check(gpu.instance, deadline, "WebGPU retained controls validation");
        gpu.gpuDone(deadline, "WebGPU retained controls write");
    } catch (...) {
        gpu.markClosed();
        throw;
    }
}

void M1Preview::State::swapHistory() noexcept {
    std::swap(image, nextImage);
    if (feedbackStep) {
        std::swap(activeBindings.group, activeBindings.nextGroup);
        ++feedbackStep;
    }
}

void M1Preview::rePresent() {
    auto& gpu = *state;
    if (shouldClose() || !gpu.image || gpu.indeterminate)
        throw std::runtime_error("WebGPU preview has no recoverable retained image");
    try {
        const State::Publication publication{PublicationOwner::retained, gpu.feedbackStep, gpu.feedbackStep};
        gpu.publishFrame(gpu.image, publication, Clock::now() + frameTimeout);
        gpu.record(publication, PublicationEvent::restored);
    } catch (...) {
        gpu.markClosed();
        throw;
    }
}

M1Preview::~M1Preview() {
    try {
        retireLiveReadback();
    } catch (const std::exception&) {
        // Shutdown cannot retain a stalled device. Cancel its remaining work
        // and callbacks explicitly instead of treating a map cancellation as a drain.
        state->device.Destroy();
    }
}

bool M1Preview::retireLiveReadback() {
    auto& gpu = *state;
    if (!gpu.liveReadback) return false;
    gpu.liveReadback->quarantined = true;
    if (!gpu.drainLiveReadback(Clock::now() + frameTimeout))
        throw std::runtime_error("WebGPU live readback retirement did not complete");
    return true;
}

bool M1Preview::State::drainLiveReadback(Clock::time_point deadline) {
    auto& pending = *liveReadback;
    auto completed = [&](wgpu::Future future) {
        const auto remaining = std::chrono::duration_cast<std::chrono::nanoseconds>(deadline - Clock::now()).count();
        return instance.WaitAny(future, std::max<int64_t>(0, remaining)) == wgpu::WaitStatus::Success;
    };
    // Keep the failed slot until work referring to its buffer has ended. A map
    // failure or cancellation can arrive before the queued texture copy ends.
    if (!deviceLost()) {
        if (!pending.queueDrained) {
            auto queueDrained = std::make_shared<bool>(false);
            pending.queueDrain = queue.OnSubmittedWorkDone(waitOnly,
                [queueDrained](wgpu::QueueWorkDoneStatus status, wgpu::StringView) {
                    *queueDrained = status == wgpu::QueueWorkDoneStatus::Success;
                });
            pending.queueDrained = std::move(queueDrained);
        }
#ifdef VOSC_RECOVERY_TESTING
        if (delayLiveRetirement) return false;
#endif
        if (!completed(pending.queueDrain)) return false;
        if (!*pending.queueDrained) {
            pending.queueDrained.reset();
            return false;
        }
    }
    if (pending.transfer.buffer) {
        pending.transfer.buffer.Destroy();
        pending.transfer.buffer = nullptr;
    }
    if (!completed(pending.transfer.future)) return false;
    liveReadback.reset();
    return true;
}

void M1Preview::State::gpuDone(Clock::time_point deadline, const char* operation) {
    auto completed = std::make_shared<bool>(false);
    auto work = queue.OnSubmittedWorkDone(waitOnly,
        [completed](wgpu::QueueWorkDoneStatus status, wgpu::StringView) {
            *completed = status == wgpu::QueueWorkDoneStatus::Success;
        });
    wait(instance, work, deadline, operation);
    if (!*completed) throw std::runtime_error(std::string(operation) + " failed");
}

float M1Preview::State::frameTime(const Bindings& bindings) const {
    return bindings.fixedTime.value_or(std::chrono::duration<float>(Clock::now() - started).count());
}

void M1Preview::State::render(wgpu::CommandEncoder encoder, const wgpu::RenderPipeline& program,
                              const Bindings& bindings, const wgpu::Texture& target, float time) {
    const std::array<float, 4> values{static_cast<float>(target.GetWidth()), static_cast<float>(target.GetHeight()),
        time, 0.f};
    static_assert(sizeof(values) == rendererUniformBytes);
    queue.WriteBuffer(bindings.frameBuffer, 0, values.data(), sizeof(values));
    auto pass = beginImagePass(encoder, target);
    pass.SetPipeline(program);
    pass.SetBindGroup(0, bindings.group);
    pass.Draw(3);
    pass.End();
}

wgpu::Texture M1Preview::State::acquireSurface() {
    wgpu::SurfaceTexture current;
    surface.GetCurrentTexture(&current);
    if ((current.status != wgpu::SurfaceGetCurrentTextureStatus::SuccessOptimal &&
         current.status != wgpu::SurfaceGetCurrentTextureStatus::SuccessSuboptimal) || !current.texture)
        throw std::runtime_error("Could not acquire a WebGPU surface texture (status " +
                                 std::to_string(static_cast<int>(current.status)) + ")");
    return std::move(current.texture);
}

void M1Preview::State::copyToSurface(wgpu::CommandEncoder encoder, const wgpu::Texture& target,
                                     const wgpu::Texture& drawable) {
    wgpu::TexelCopyTextureInfo from;
    from.texture = target;
    wgpu::TexelCopyTextureInfo to;
    to.texture = drawable;
    const wgpu::Extent3D size{target.GetWidth(), target.GetHeight(), 1};
    encoder.CopyTextureToTexture(&from, &to, &size);
}

void M1Preview::State::publishFrame(const wgpu::Texture& target, Publication publication,
                                    Clock::time_point deadline, bool rejectLate, bool failAfterPresent,
                                    std::optional<float> renderTime) {
    if (indeterminate || deviceLost()) throw std::runtime_error("WebGPU preview state was lost");
    ErrorScopes submissionErrors(device);
    const auto drawable = surface ? acquireSurface() : wgpu::Texture{};
    uint64_t acquisition = 0;
#ifdef VOSC_RECOVERY_TESTING
    if (drawable) {
        if (surfaceAcquisition != drawable.Get()) {
            surfaceAcquisition = drawable.Get();
            ++acquisitionSequence;
        }
        acquisition = acquisitionSequence;
    }
#endif
    if (drawable || renderTime) {
        auto encoder = device.CreateCommandEncoder();
        if (renderTime) {
            if (activeComposition) renderLayers(encoder, *activeComposition, target, *renderTime);
            else render(encoder, pipeline, activeBindings, target, *renderTime);
        }
        if (drawable) copyToSurface(encoder, target, drawable);
        const auto commands = encoder.Finish();
        queue.Submit(1, &commands);
    }
    submissionErrors.check(instance, deadline, drawable ? "WebGPU surface copy validation" : "WebGPU offscreen validation");
    gpuDone(deadline, drawable ? "WebGPU surface copy" : "WebGPU offscreen completion");
    if (renderTime) record(publication, PublicationEvent::render_complete);
    if (drawable) record(publication, PublicationEvent::surface_copy_complete, acquisition);
#ifdef VOSC_RECOVERY_TESTING
    if (rejectLate) {
        record(publication, PublicationEvent::injected_late, acquisition);
        throw std::runtime_error(drawable ? "Injected WebGPU failure after surface copy" : "Injected WebGPU failure after offscreen completion");
    }
#else
    (void)rejectLate;
    (void)failAfterPresent;
#endif
    if (deviceLost()) throw std::runtime_error("WebGPU device was lost before presentation");
    if (!surface) {
#ifdef VOSC_RECOVERY_TESTING
        if (failAfterPresent) {
            device.Destroy();
            throw std::runtime_error("Injected WebGPU device loss before offscreen publication");
        }
#endif
        record(publication, PublicationEvent::offscreen_complete);
        return;
    }

    // Dawn may return Success after consuming a swapchain error. Observe
    // scopes and loss before accepting the completed image and its history.
    ErrorScopes presentErrors(device);
    record(publication, PublicationEvent::present_enter, acquisition);
    indeterminate = true;
    try {
        const auto status = surface.Present();
#ifdef VOSC_RECOVERY_TESTING
        surfaceAcquisition = nullptr;
#endif
        presentErrors.check(instance, deadline, "WebGPU presentation observation");
        if (status != wgpu::Status::Success || deviceLost())
            throw std::runtime_error("WebGPU presentation outcome is indeterminate");
#ifdef VOSC_RECOVERY_TESTING
        if (failAfterPresent) throw std::runtime_error("Injected WebGPU failure after presentation entry");
#endif
    } catch (...) {
        record(publication, PublicationEvent::present_indeterminate, acquisition);
        throw;
    }
    indeterminate = false;
    record(publication, PublicationEvent::present_accepted, acquisition);
}

void M1Preview::State::record(Publication publication, PublicationEvent event, uint64_t acquisition) noexcept {
#ifdef VOSC_RECOVERY_TESTING
    if (trace.size == trace.records.size()) {
        trace.overflow = true;
        return;
    }
    trace.records[trace.size++] = {publication.owner, event, publication.inputStep, publication.outputStep, acquisition};
#else
    (void)publication;
    (void)event;
    (void)acquisition;
#endif
}

void M1Preview::draw() {
    auto& gpu = *state;
    if (shouldClose()) throw std::runtime_error("WebGPU preview window closed");
    if (gpu.indeterminate) throw std::runtime_error("WebGPU preview state was lost");
    gpu.instance.ProcessEvents();
    auto* composition = gpu.activeComposition.get();
    const float time = composition && composition->fixedTime ? *composition->fixedTime : gpu.frameTime(gpu.activeBindings);
    if (composition || gpu.feedbackStep || !gpu.surface) {
        const auto step = composition ? State::nextLayerStep(*composition) : (gpu.feedbackStep ? gpu.feedbackStep + 1 : 0);
        const State::Publication publication{PublicationOwner::next, gpu.feedbackStep, step};
        try {
            gpu.publishFrame(gpu.nextImage, publication, Clock::now() + frameTimeout, false, false, time);
        } catch (...) {
            if (!gpu.indeterminate && !deviceLost()) rePresent();
            throw;
        }
        if (composition) {
            State::acceptLayers(*composition);
            std::swap(gpu.image, gpu.nextImage);
            gpu.feedbackStep = step;
        } else {
            gpu.swapHistory();
        }
        gpu.record(publication, PublicationEvent::accepted);
    } else {
        const auto drawable = gpu.acquireSurface();
        auto encoder = gpu.device.CreateCommandEncoder();
        gpu.render(encoder, gpu.pipeline, gpu.activeBindings, gpu.image, time);
        gpu.copyToSurface(encoder, gpu.image, drawable);
        const auto commands = encoder.Finish();
        gpu.queue.Submit(1, &commands);
        if (gpu.surface.Present() != wgpu::Status::Success)
            throw std::runtime_error("WebGPU could not present the preview frame");
    }
    presentedTime = time;
    ++frames;
}

uint64_t M1Preview::feedbackStep() const { return state->feedbackStep; }

const char* M1Preview::feedbackFormat() const {
    return !state->activeComposition && state->format == wgpu::TextureFormat::BGRA8Unorm ? "bgra8unorm" : "rgba8unorm";
}

bool M1Preview::presentationIndeterminate() const { return state->indeterminate; }

#ifdef VOSC_RECOVERY_TESTING
void M1Preview::resetPublicationTrace() { state->trace = {}; }

const M1Preview::PublicationTrace& M1Preview::publicationTrace() const { return state->trace; }

std::vector<uint8_t> M1Preview::readbackFixedFrame() const {
    const auto& gpu = *state;
    const auto fixedTime = gpu.activeComposition ? gpu.activeComposition->fixedTime : gpu.activeBindings.fixedTime;
    if (!fixedTime)
        throw std::runtime_error("A bounded fixed-time WebGPU frame is required");
    return readbackFrame(frameTimeout, false);
}
#endif

std::vector<uint8_t> M1Preview::readbackAcceptedFrame() const {
    return readbackFrame(std::chrono::milliseconds(400), true);
}

std::vector<uint8_t> M1Preview::readbackFrame(std::chrono::milliseconds timeout,
                                            [[maybe_unused]] bool allowTestGate) const {
    const auto& gpu = *state;
    if (gpu.indeterminate || gpu.deviceLost())
        throw std::runtime_error("A bounded accepted WebGPU frame is required");
    const auto readback = submitFrameReadback(gpu.device, gpu.queue, gpu.image, gpu.format, width, height);
    const auto deadline = Clock::now() + timeout;
#ifdef VOSC_RECOVERY_TESTING
    // The test can delay observation of a real submitted texture copy and map.
    // The private Host strips this environment variable from ordinary launches.
    std::filesystem::path gate;
    if (const auto* directory = std::getenv("VOSC_SNAPSHOT_TEST_GATE");
        allowTestGate && directory && directory[0] == '/') {
        std::error_code error;
        if (std::filesystem::remove(std::filesystem::path(directory) / "arm", error)) {
            gate = directory;
            std::ofstream(gate / "submitted").put('\n');
            while (Clock::now() < deadline && !std::filesystem::exists(gate / "release", error))
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }
    }
#endif
    try {
        if (Clock::now() >= deadline) throw std::runtime_error("WebGPU frame capture timed out");
        wait(gpu.instance, readback.future, deadline, "WebGPU frame capture");
    } catch (...) {
        readback.buffer.Destroy();
#ifdef VOSC_RECOVERY_TESTING
        if (!gate.empty()) std::ofstream(gate / "cancelled").put('\n');
#endif
        throw;
    }
    auto pixels = takeFrameReadback(readback);
#ifdef VOSC_RECOVERY_TESTING
    if (!gate.empty()) std::ofstream(gate / "drained").put('\n');
#endif
    return std::move(pixels.rgba);
}

void M1Preview::submitLiveReadback() {
    auto& gpu = *state;
    if (gpu.liveReadback && gpu.liveReadback->quarantined)
        gpu.drainLiveReadback(Clock::now());
    if (gpu.liveReadback || gpu.indeterminate || gpu.deviceLost())
        throw std::runtime_error("WebGPU live readback is unavailable");
    gpu.liveReadback.emplace(State::LiveReadback{
        submitFrameReadback(gpu.device, gpu.queue, gpu.image, gpu.format, width, height,
                            std::exchange(gpu.idleLiveBuffer, nullptr)), false, {}, {}});
}

#ifdef VOSC_RECOVERY_TESTING
void M1Preview::configureLiveReadbackFault(bool rejectCopy, bool delayRetirement) {
    state->rejectLiveCopy = rejectCopy;
    state->delayLiveRetirement = delayRetirement;
}
#endif

std::optional<M1Preview::ReadbackPixels> M1Preview::pollLiveReadback() {
    auto& gpu = *state;
    if (!gpu.liveReadback) return {};
    auto& pending = *gpu.liveReadback;
    if (pending.quarantined) {
        if (!gpu.drainLiveReadback(Clock::now())) return {};
        throw std::runtime_error("WebGPU live readback was discarded");
    }
    const auto status = gpu.instance.WaitAny(pending.transfer.future, 0);
    if (status == wgpu::WaitStatus::TimedOut) return {};
    try {
#ifdef VOSC_RECOVERY_TESTING
        if (std::exchange(gpu.rejectLiveCopy, false))
            throw std::runtime_error("Injected WebGPU live readback failure");
#endif
        if (status != wgpu::WaitStatus::Success) throw std::runtime_error("WebGPU live readback failed");
        auto pixels = takeFrameReadback(pending.transfer);
        gpu.idleLiveBuffer = std::move(pending.transfer.buffer);
        gpu.liveReadback.reset();
        return pixels;
    } catch (...) {
        pending.quarantined = true;
        throw;
    }
}

void M1Preview::State::markClosed() {
    closed = true;
    if (window) glfwSetWindowShouldClose(window.get(), GLFW_TRUE);
}

bool M1Preview::shouldClose() const {
    return state->closed || (state->window && glfwWindowShouldClose(state->window.get()));
}

bool M1Preview::hasDevice() const { return static_cast<bool>(state->device); }

bool M1Preview::State::deviceLost() const {
    return device && instance.WaitAny(device.GetLostFuture(), 0) == wgpu::WaitStatus::Success;
}

bool M1Preview::deviceLost() const { return state->deviceLost(); }

bool M1Preview::visible() const {
    return state->window && glfwGetWindowAttrib(state->window.get(), GLFW_VISIBLE) == GLFW_TRUE;
}

} // namespace webgpu

#endif
