#pragma once

#include <array>
#include <chrono>
#include <cstddef>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace webgpu {

struct GlslDiagnostic {
    std::string message;
    std::size_t line = 0;
};

struct GlslControl {
    std::string name;
    std::size_t arity;
    std::array<float, 4> defaultValue{};
    std::size_t offset;
    bool active = true;
};

enum class GlslDraftProfile { Ordinary, HydraSelfFeedback };

struct GlslProfileResult {
    enum class Status { Ready, Unsupported, Error };
    Status status = Status::Error;
    std::vector<GlslDiagnostic> diagnostics;
    std::vector<GlslControl> controls;
    std::string adaptedSource;
    // Guard-masked GLSL for validation when translating compiler-owned Hydra.
    std::string validationSource;
};

GlslProfileResult classifyGlsl(std::string_view source, GlslDraftProfile profile = GlslDraftProfile::Ordinary);
struct WgslDraftInterface {
    std::vector<GlslControl> controls;
    bool selfFeedback = false;
};

// Direct Hydra TSL shaders carry their control defaults in the hashed source.
WgslDraftInterface catalogWgslDraftInterface(std::string_view source, bool hydraTsl = false, bool layerHistorySampler = false);
std::string shaderDigest(std::string_view source);

struct GlslTranslationTools {
    std::filesystem::path directory;
    static GlslTranslationTools fromEnvironment();
};

struct GlslTranslationResult {
    enum class Status { Success, Unavailable, Error, Canceled, TimedOut };
    Status status = Status::Error;
    std::vector<GlslDiagnostic> diagnostics;
    std::vector<GlslControl> controls;
    std::string wgsl;
    std::string artifactDigest;
    std::string compilerIdentity;
    bool selfFeedback = false;
};

class GlslTranslationJob {
public:
    GlslTranslationJob() = default;
    ~GlslTranslationJob();
    GlslTranslationJob(const GlslTranslationJob&) = delete;
    GlslTranslationJob& operator=(const GlslTranslationJob&) = delete;

    // A canceled result must still be collected before another job can start.
    bool start(GlslTranslationTools tools, std::string source,
               std::chrono::steady_clock::time_point deadline, GlslDraftProfile profile = GlslDraftProfile::Ordinary);
    void cancel();
    std::optional<GlslTranslationResult> take();
    bool busy() const { return static_cast<bool>(state); }

private:
    struct State;
    std::shared_ptr<State> state;
    std::thread worker;
};

} // namespace webgpu
