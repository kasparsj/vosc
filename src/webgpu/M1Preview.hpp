#pragma once

#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <variant>
#include <vector>

struct GLFWwindow;

namespace webgpu {

class M1Preview {
public:
    struct Pixel {
        uint32_t x;
        uint32_t y;
        std::array<uint8_t, 4> rgba;
    };
    struct Frame {
        std::array<Pixel, 4> pixels{};
        float time = 0;
    };

    explicit M1Preview(GLFWwindow* outgoing);
    M1Preview(GLFWwindow* outgoing, const std::string& fragment);
    M1Preview(int width, int height, const std::string& title);
    M1Preview(uint32_t width, uint32_t height);
    using ControlLane = std::array<float, 4>;

    bool prepare(const std::string& fragment, std::string entryPoint = "fs_main",
                 const std::vector<ControlLane>& controls = {}, std::optional<float> fixedTime = {},
                 bool selfFeedback = false);
    enum class LayerBlend { replace, alpha, add };
    enum class LayerFeedback { none, staticOnce, continuous };
    struct LayerShader {
        uint32_t width, height;
        std::string wgsl;
        std::vector<ControlLane> controls;
        LayerFeedback feedback = LayerFeedback::none;
        bool translated = false;
    };
    struct LayerImage {
        uint32_t width, height;
        std::vector<uint8_t> rgba;
    };
    struct LayerBoxes {
        uint32_t width, height;
        // Center xyz, edge length and opaque RGBA.
        std::vector<std::array<float, 8>> instances;
    };
    struct Layer {
        std::variant<LayerShader, LayerImage, LayerBoxes> source;
        // Pixel coordinates from the top left. Rotate clockwise around the center.
        std::array<float, 4> rect;
        float rotationDegrees = 0;
        float opacity = 1;
        LayerBlend blend = LayerBlend::alpha;
    };
    static void validateLayers(const std::vector<Layer>& layers, uint32_t width, uint32_t height);
    bool prepareLayers(std::vector<Layer> layers, std::optional<float> fixedTime = {});
    enum class PublicationOwner { candidate, retained, next };
    enum class PublicationEvent {
        render_complete, surface_copy_complete, offscreen_complete, injected_early, injected_late,
        present_enter, present_accepted, present_indeterminate, accepted, restored
    };
#ifdef VOSC_RECOVERY_TESTING
    struct PublicationRecord {
        PublicationOwner owner;
        PublicationEvent event;
        uint64_t inputStep, outputStep, acquisition;
    };
    struct PublicationTrace {
        std::array<PublicationRecord, 12> records{};
        std::size_t size = 0;
        bool overflow = false;
    };
    void resetPublicationTrace();
    const PublicationTrace& publicationTrace() const;
    std::vector<uint8_t> readbackFixedFrame() const;
#endif
    std::vector<uint8_t> readbackAcceptedFrame() const;
    struct ReadbackPixels {
        uint32_t width, height;
        std::vector<uint8_t> rgba;
    };
#ifdef VOSC_RECOVERY_TESTING
    void configureLiveReadbackFault(bool rejectCopy, bool delayRetirement);
#endif
    void submitLiveReadback();
    std::optional<ReadbackPixels> pollLiveReadback();
    bool retireLiveReadback();
    bool pollPreparation();
    void cancelPreparation();
    void setPreparedControls(const std::vector<ControlLane>& controls);
    Frame stagePrepared();
    void publishPrepared(bool rejectFrame = false, bool rejectLate = false, bool failAfterPresent = false);
    void presentPrepared(bool rejectFrame = false);
    ~M1Preview();
    void draw();
    Frame stageControls(const std::vector<ControlLane>& controls);
    void publishControls(bool rejectLate = false, bool failAfterPresent = false);
    void discardStagedControls();
    void rePresent();
    uint64_t feedbackStep() const;
    const char* feedbackFormat() const;
    bool presentationIndeterminate() const;
    bool visible() const;
    bool shouldClose() const;
    bool hasDevice() const;
    bool deviceLost() const;

    std::array<Pixel, 4> pixels{};
    float presentedTime = 0;
    std::string backend;
    std::string adapter;
    uint64_t frames = 0;
    uint64_t contextId = 0;
    uint32_t width = 0;
    uint32_t height = 0;

private:
    struct State;
    explicit M1Preview(std::unique_ptr<State> state);
    std::vector<uint8_t> readbackFrame(std::chrono::milliseconds timeout, bool allowTestGate) const;
    std::unique_ptr<State> state;
};

} // namespace webgpu
