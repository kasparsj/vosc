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
#include <stdexcept>
#include <string_view>
#include <utility>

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
                        std::copy_n(value.data(), std::min(value.size(), result.detail.size() - 1), result.detail.data());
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

using Window = std::unique_ptr<GLFWwindow, decltype(&glfwDestroyWindow)>;

Window createWindow(GLFWwindow* outgoing) {
    int x, y, width, height;
    glfwGetWindowPos(outgoing, &x, &y);
    glfwGetWindowSize(outgoing, &width, &height);
    glfwDefaultWindowHints();
    glfwWindowHint(GLFW_CLIENT_API, GLFW_NO_API);
    glfwWindowHint(GLFW_VISIBLE, GLFW_FALSE);
    glfwWindowHint(GLFW_RESIZABLE, GLFW_FALSE);
    Window window(glfwCreateWindow(width, height, "VOSC Draft Preview (WebGPU)", nullptr, nullptr),
                  glfwDestroyWindow);
    glfwDefaultWindowHints();
    if (!window) throw std::runtime_error("Could not create the WebGPU preview window");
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

} // namespace

struct M1Preview::State {
    explicit State(GLFWwindow* outgoing) : window(createWindow(outgoing)) {}
    enum class Preparation { idle, adapter, device, pipeline, ready };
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
    struct Bindings {
        wgpu::BindGroup group;
        wgpu::BindGroup nextGroup;
        wgpu::PipelineLayout layout;
        wgpu::Buffer controlBuffer;
        std::vector<ControlLane> controls;
        std::optional<float> fixedTime;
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
    bool indeterminate = false;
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
                          const wgpu::Texture& history = {}, const wgpu::Texture& next = {});
    void writeControls(const Bindings& bindings, const std::vector<ControlLane>& controls);
    void compile(uint32_t width, uint32_t height);
    void clearCandidate() noexcept;
    void swapHistory() noexcept;
    float frameTime(const Bindings& bindings) const;
    wgpu::Texture makeImage(uint32_t width, uint32_t height, bool history) const;
    wgpu::RenderPassEncoder beginImagePass(wgpu::CommandEncoder encoder, const wgpu::Texture& target);
    void render(wgpu::CommandEncoder encoder, const wgpu::RenderPipeline& program,
                const Bindings& bindings, const wgpu::Texture& target, float time);
    std::array<Pixel, 4> renderAndRead(const wgpu::RenderPipeline& program, const Bindings& bindings,
                                     wgpu::Texture& target, uint32_t width, uint32_t height,
                                     float time, Clock::time_point deadline,
                                     const wgpu::Texture& seed = {}, const std::vector<ControlLane>* values = nullptr);
    void gpuDone(Clock::time_point deadline, const char* operation);
    bool deviceLost() const;
    wgpu::Texture acquireSurface();
    void copyToSurface(wgpu::CommandEncoder encoder, const wgpu::Texture& target, const wgpu::Texture& drawable);
    void publishFrame(const wgpu::Texture& target, Publication publication, Clock::time_point deadline,
                      bool rejectLate = false, bool failAfterPresent = false, std::optional<float> renderTime = {});
    void record(Publication publication, PublicationEvent event, uint64_t acquisition = 0) noexcept;
};

M1Preview::M1Preview(GLFWwindow* outgoing) : state(std::make_unique<State>(outgoing)) {
    auto& gpu = *state;
    const auto timedWait = wgpu::InstanceFeatureName::TimedWaitAny;
    wgpu::InstanceDescriptor instanceDescriptor;
    instanceDescriptor.requiredFeatureCount = 1;
    instanceDescriptor.requiredFeatures = &timedWait;
    gpu.instance = wgpu::CreateInstance(&instanceDescriptor);
    if (!gpu.instance) throw std::runtime_error("Could not create the Dawn instance");
    gpu.surface = createSurface(gpu.instance, gpu.window.get());
    if (!gpu.surface) throw std::runtime_error("Could not create the WebGPU preview surface");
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
    if (gpu.device) {
        try {
            gpu.compile(width, height);
        } catch (...) {
            cancelPreparation();
            throw;
        }
    } else {
        wgpu::RequestAdapterOptions options;
        options.backendType = gpu.nativeBackend;
        options.compatibleSurface = gpu.surface;
        gpu.selected = std::make_shared<Creation<wgpu::Adapter>>();
        gpu.future = gpu.instance.RequestAdapter(&options, waitOnly,
            [result = gpu.selected](wgpu::RequestAdapterStatus status, wgpu::Adapter handle, wgpu::StringView detail) {
                if (status == wgpu::RequestAdapterStatus::Success) result->handle = std::move(handle);
                else result->detail = message(detail);
            });
        gpu.phase = State::Preparation::adapter;
    }
    return true;
}

bool M1Preview::pollPreparation() {
    auto& gpu = *state;
    using Phase = State::Preparation;
    if (gpu.phase == Phase::ready) return true;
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
            throw;
        }
        gpu.compile(width, height);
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

void M1Preview::cancelPreparation() {
    auto& gpu = *state;
    gpu.source.clear();
    gpu.candidateControls.clear();
    if (gpu.phase == State::Preparation::ready || gpu.phase == State::Preparation::idle) {
        gpu.clearCandidate();
    } else {
        // Keep one pending Dawn operation until its callback can be drained.
        gpu.abandoned = true;
    }
}

void M1Preview::State::clearCandidate() noexcept {
    compiled.reset();
    candidateFrame.reset();
    candidateBindings = {};
    candidateInput = nullptr;
    candidateImage = nullptr;
    candidateFeedback = false;
    phase = Preparation::idle;
}

void M1Preview::State::configure(uint32_t& width, uint32_t& height) {
    queue = device.GetQueue();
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

    int backingWidth, backingHeight;
    glfwGetFramebufferSize(window.get(), &backingWidth, &backingHeight);
    if (backingWidth < 2 || backingHeight < 2)
        throw std::runtime_error("WebGPU preview window has no usable framebuffer");
    width = static_cast<uint32_t>(backingWidth);
    height = static_cast<uint32_t>(backingHeight);

    wgpu::BufferDescriptor bufferDescriptor;
    bufferDescriptor.size = rendererUniformBytes;
    bufferDescriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::Uniform;
    uniformBuffer = device.CreateBuffer(&bufferDescriptor);

    frameBindings = makeBindings({});
    vertex = shaderModule(device, vertexSource);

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
                                                         const wgpu::Texture& history, const wgpu::Texture& next) {
    Bindings bindings;
    std::array<wgpu::BindGroupLayoutEntry, 3> entries{};
    std::array<wgpu::BindGroupEntry, 3> resources{};
    entries[0].binding = 0;
    entries[0].visibility = wgpu::ShaderStage::Fragment;
    entries[0].buffer.type = wgpu::BufferBindingType::Uniform;
    entries[0].buffer.minBindingSize = rendererUniformBytes;
    resources[0].binding = 0;
    resources[0].buffer = uniformBuffer;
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
        resources[count - 1].textureView = next.CreateView();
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
    if (candidateFeedback) {
        ErrorScopes errors(device);
        candidateInput = makeImage(width, height, true);
        candidateImage = makeImage(width, height, true);
        candidateBindings = makeBindings(candidateControls, candidateInput, candidateImage);
        errors.check(instance, Clock::now() + frameTimeout, "WebGPU feedback resource setup");
    } else {
        candidateBindings = candidateControls.empty() ? frameBindings : makeBindings(candidateControls);
    }
    candidateBindings.fixedTime = candidateTime;
    candidateControls.clear();
    wgpu::ColorTargetState target;
    target.format = format;
    wgpu::FragmentState fragment;
    fragment.module = shaderModule(device, source);
    fragment.entryPoint = std::string_view(entryPoint);
    fragment.targetCount = 1;
    fragment.targets = &target;
    wgpu::RenderPipelineDescriptor descriptor;
    descriptor.layout = candidateBindings.layout;
    descriptor.vertex.module = vertex;
    descriptor.vertex.entryPoint = "vs_main";
    descriptor.fragment = &fragment;
    compiled = std::make_shared<Creation<wgpu::RenderPipeline>>();
    future = device.CreateRenderPipelineAsync(&descriptor, waitOnly,
        [result = compiled](wgpu::CreatePipelineAsyncStatus status, wgpu::RenderPipeline handle, wgpu::StringView detail) {
            if (status == wgpu::CreatePipelineAsyncStatus::Success) result->handle = std::move(handle);
            else result->detail = message(detail);
        });
    source.clear();
    phase = Preparation::pipeline;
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

wgpu::RenderPassEncoder M1Preview::State::beginImagePass(wgpu::CommandEncoder encoder,
                                                        const wgpu::Texture& target) {
    wgpu::RenderPassColorAttachment color;
    color.view = target.CreateView();
    color.loadOp = wgpu::LoadOp::Clear;
    color.storeOp = wgpu::StoreOp::Store;
    color.clearValue = {0, 0, 0, 0};
    wgpu::RenderPassDescriptor descriptor;
    descriptor.colorAttachmentCount = 1;
    descriptor.colorAttachments = &color;
    return encoder.BeginRenderPass(&descriptor);
}

std::array<M1Preview::Pixel, 4> M1Preview::State::renderAndRead(
        const wgpu::RenderPipeline& program, const Bindings& bindings, wgpu::Texture& target,
        uint32_t width, uint32_t height, float time, Clock::time_point deadline,
        const wgpu::Texture& seed, const std::vector<ControlLane>* values) {
    ErrorScopes errors(device);
    if (!target) target = makeImage(width, height, false);
    if (values) writeControls(bindings, *values);
    // Read four pixels from the same GPU image that the surface will present.
    std::array<Pixel, 4> samples{{{width / 4, height / 4, {}}, {3 * width / 4, height / 4, {}},
                                  {width / 4, 3 * height / 4, {}}, {3 * width / 4, 3 * height / 4, {}}}};
    wgpu::BufferDescriptor readbackDescriptor;
    readbackDescriptor.size = bytesPerRow * samples.size();
    readbackDescriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead;
    auto readback = device.CreateBuffer(&readbackDescriptor);
    auto encoder = device.CreateCommandEncoder();
    if (seed) beginImagePass(encoder, seed).End();
    render(encoder, program, bindings, target, time);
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
    const float time = gpu.frameTime(gpu.candidateBindings);
    const auto samples = gpu.renderAndRead(gpu.compiled->handle, gpu.candidateBindings, gpu.candidateImage,
                                           width, height, time, deadline, gpu.candidateInput);
    gpu.record({PublicationOwner::candidate, 0, gpu.candidateFeedback ? 1u : 0u}, PublicationEvent::render_complete);
    return gpu.candidateFrame.emplace(Frame{samples, time});
}

void M1Preview::publishPrepared(bool rejectFrame, bool rejectLate, bool failAfterPresent) {
    auto& gpu = *state;
    if (!gpu.candidateFrame) throw std::runtime_error("There is no staged WebGPU frame");
    const State::Publication publication{PublicationOwner::candidate, 0, gpu.candidateFeedback ? 1u : 0u};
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
    if (!frames) glfwShowWindow(gpu.window.get());
#endif
    try {
        gpu.publishFrame(gpu.candidateImage, publication, Clock::now() + frameTimeout, rejectLate, failAfterPresent);
    } catch (...) {
        if (!frames) glfwHideWindow(gpu.window.get());
        throw;
    }
#ifndef __APPLE__
    if (!frames) glfwShowWindow(gpu.window.get());
#endif
    gpu.pipeline = std::move(gpu.compiled->handle);
    gpu.activeBindings = std::move(gpu.candidateBindings);
    gpu.image = std::move(gpu.candidateImage);
    gpu.nextImage = std::move(gpu.candidateInput);
    if (gpu.nextImage) std::swap(gpu.activeBindings.group, gpu.activeBindings.nextGroup);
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
    if (!gpu.feedbackStep) gpu.nextImage = nullptr;
    if (gpu.indeterminate || deviceLost() || gpu.activeBindings.controls.empty()) return;
    try {
        ErrorScopes errors(gpu.device);
        const auto deadline = Clock::now() + frameTimeout;
        gpu.writeControls(gpu.activeBindings, gpu.activeBindings.controls);
        errors.check(gpu.instance, deadline, "WebGPU retained controls validation");
        gpu.gpuDone(deadline, "WebGPU retained controls write");
    } catch (...) {
        glfwSetWindowShouldClose(gpu.window.get(), GLFW_TRUE);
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
        glfwSetWindowShouldClose(gpu.window.get(), GLFW_TRUE);
        throw;
    }
}

M1Preview::~M1Preview() = default;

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
    queue.WriteBuffer(uniformBuffer, 0, values.data(), sizeof(values));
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
    ErrorScopes copyErrors(device);
    const auto drawable = acquireSurface();
    uint64_t acquisition = 0;
#ifdef VOSC_RECOVERY_TESTING
    if (surfaceAcquisition != drawable.Get()) {
        surfaceAcquisition = drawable.Get();
        ++acquisitionSequence;
    }
    acquisition = acquisitionSequence;
#endif
    auto encoder = device.CreateCommandEncoder();
    if (renderTime) render(encoder, pipeline, activeBindings, target, *renderTime);
    copyToSurface(encoder, target, drawable);
    const auto commands = encoder.Finish();
    queue.Submit(1, &commands);
    copyErrors.check(instance, deadline, "WebGPU surface copy validation");
    gpuDone(deadline, "WebGPU surface copy");
    if (renderTime) record(publication, PublicationEvent::render_complete);
    record(publication, PublicationEvent::surface_copy_complete, acquisition);
#ifdef VOSC_RECOVERY_TESTING
    if (rejectLate) {
        record(publication, PublicationEvent::injected_late, acquisition);
        throw std::runtime_error("Injected WebGPU failure after surface copy");
    }
#else
    (void)rejectLate;
    (void)failAfterPresent;
#endif
    if (deviceLost()) throw std::runtime_error("WebGPU device was lost before presentation");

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
    const float time = gpu.frameTime(gpu.activeBindings);
    if (gpu.feedbackStep) {
        const State::Publication publication{PublicationOwner::next, gpu.feedbackStep, gpu.feedbackStep + 1};
        try {
            gpu.publishFrame(gpu.nextImage, publication, Clock::now() + frameTimeout, false, false, time);
        } catch (...) {
            if (!gpu.indeterminate && !deviceLost()) rePresent();
            throw;
        }
        gpu.swapHistory();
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
    return state->format == wgpu::TextureFormat::BGRA8Unorm ? "bgra8unorm" : "rgba8unorm";
}

bool M1Preview::presentationIndeterminate() const { return state->indeterminate; }

#ifdef VOSC_RECOVERY_TESTING
void M1Preview::resetPublicationTrace() { state->trace = {}; }

const M1Preview::PublicationTrace& M1Preview::publicationTrace() const { return state->trace; }

std::vector<uint8_t> M1Preview::readbackFixedFrame() const {
    const auto& gpu = *state;
    if (!gpu.activeBindings.fixedTime || !gpu.image || gpu.indeterminate ||
        uint64_t(width) * height > 1024 * 1024)
        throw std::runtime_error("A bounded fixed-time WebGPU frame is required");
    const uint32_t rowBytes = width * 4;
    const uint32_t stride = (rowBytes + bytesPerRow - 1) & ~(bytesPerRow - 1);
    wgpu::BufferDescriptor bufferDescriptor;
    bufferDescriptor.size = static_cast<uint64_t>(stride) * height;
    bufferDescriptor.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead;
    auto buffer = gpu.device.CreateBuffer(&bufferDescriptor);
    auto encoder = gpu.device.CreateCommandEncoder();
    wgpu::TexelCopyTextureInfo from;
    from.texture = gpu.image;
    wgpu::TexelCopyBufferInfo to;
    to.buffer = buffer;
    to.layout.bytesPerRow = stride;
    const wgpu::Extent3D size{width, height, 1};
    encoder.CopyTextureToBuffer(&from, &to, &size);
    auto commands = encoder.Finish();
    gpu.queue.Submit(1, &commands);
    auto mapped = std::make_shared<bool>(false);
    auto map = buffer.MapAsync(wgpu::MapMode::Read, 0, bufferDescriptor.size, waitOnly,
        [mapped](wgpu::MapAsyncStatus status, wgpu::StringView) { *mapped = status == wgpu::MapAsyncStatus::Success; });
    wait(gpu.instance, map, Clock::now() + frameTimeout, "WebGPU frame capture");
    if (!*mapped) throw std::runtime_error("Could not map the WebGPU frame");
    std::vector<uint8_t> rgba(static_cast<size_t>(rowBytes) * height);
    for (uint32_t y = 0; y < height; ++y) {
        if (buffer.ReadMappedRange(static_cast<size_t>(stride) * y, rgba.data() + static_cast<size_t>(rowBytes) * y,
                                   rowBytes) != wgpu::Status::Success)
            throw std::runtime_error("Could not read a WebGPU frame row");
    }
    buffer.Unmap();
    if (gpu.format == wgpu::TextureFormat::BGRA8Unorm)
        for (size_t offset = 0; offset < rgba.size(); offset += 4)
            std::swap(rgba[offset], rgba[offset + 2]);
    return rgba;
}
#endif

bool M1Preview::shouldClose() const { return glfwWindowShouldClose(state->window.get()); }

bool M1Preview::hasDevice() const { return static_cast<bool>(state->device); }

bool M1Preview::State::deviceLost() const {
    return device && instance.WaitAny(device.GetLostFuture(), 0) == wgpu::WaitStatus::Success;
}

bool M1Preview::deviceLost() const { return state->deviceLost(); }

bool M1Preview::visible() const {
    return glfwGetWindowAttrib(state->window.get(), GLFW_VISIBLE) == GLFW_TRUE;
}

} // namespace webgpu

#endif
