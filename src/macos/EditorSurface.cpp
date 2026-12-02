#ifdef __APPLE__

#include "EditorSurface.hpp"
#include "ofMain.h"
#include "ofGLProgrammableRenderer.h"
#include <OpenGL/OpenGL.h>
#include <chrono>
#include <stdexcept>
#include <thread>

namespace vosc::macos {
namespace {

// Let openFrameworks drive update and draw without registering an AppKit window.
class EditorSurface : public ofAppBaseWindow {
public:
    explicit EditorSurface(int frameRate) : interval(1'000'000'000 / frameRate) {}

    static bool allowsMultiWindow() { return false; }
    static bool doesLoop() { return false; }
    static bool needsPolling() { return false; }
    static void loop() {}
    static void pollEvents() {}

    void setup(const ofWindowSettings& settings) override {
        width = settings.getWidth();
        height = settings.getHeight();
        const CGLPixelFormatAttribute attributes[] = {kCGLPFAOpenGLProfile,
            static_cast<CGLPixelFormatAttribute>(kCGLOGLPVersion_GL4_Core), kCGLPFAAccelerated,
            static_cast<CGLPixelFormatAttribute>(0)};
        CGLPixelFormatObj format = nullptr;
        GLint count = 0;
        if (CGLChoosePixelFormat(attributes, &format, &count) != kCGLNoError || !format)
            throw std::runtime_error("No accelerated OpenGL format for the Editor preview");
        const auto created = CGLCreateContext(format, nullptr, &context);
        CGLDestroyPixelFormat(format);
        if (created != kCGLNoError || !context || CGLSetCurrentContext(context) != kCGLNoError)
            throw std::runtime_error("Could not start the Editor preview OpenGL context");

        glewExperimental = GL_TRUE;
        if (glewInit() != GLEW_OK) throw std::runtime_error("Could not load the Editor preview OpenGL functions");
        auto graphics = std::make_shared<ofGLProgrammableRenderer>(this);
        currentRenderer = graphics;
        graphics->setup(4, 1);
        // The default framebuffer has no drawable. Clear only the composition target.
        graphics->setBackgroundAuto(false);
        ofFbo::Settings target;
        target.width = width;
        target.height = height;
        target.internalformat = GL_RGBA8;
        target.textureTarget = GL_TEXTURE_2D;
        target.useDepth = true;
        target.depthStencilInternalFormat = GL_DEPTH_COMPONENT24;
        composed = std::make_unique<ofFbo>();
        composed->allocate(target);
        if (!composed->isAllocated()) throw std::runtime_error("Could not allocate the Editor composition framebuffer");
        glBindFramebuffer(GL_FRAMEBUFFER, composed->getId());
    }

    ~EditorSurface() override {
        if (!context) return;
        CGLSetCurrentContext(context);
        composed.reset();
        currentRenderer.reset();
        CGLSetCurrentContext(nullptr);
        CGLDestroyContext(context);
    }

    void makeCurrent() override {
        CGLSetCurrentContext(context);
        if (composed) glBindFramebuffer(GL_FRAMEBUFFER, composed->getId());
    }

    void update() override {
        if (nextFrame == Clock::time_point{}) nextFrame = Clock::now();
        std::this_thread::sleep_until(nextFrame);
        const auto now = Clock::now();
        nextFrame += interval;
        if (nextFrame <= now) nextFrame = now + interval;
        coreEvents.notifyUpdate();
    }

    void draw() override {
        auto& graphics = *static_cast<ofGLProgrammableRenderer*>(currentRenderer.get());
        graphics.startRender();
        composed->begin(OF_FBOMODE_PERSPECTIVE);
        graphics.clear(0, 0, 0, 1);
        coreEvents.notifyDraw();
        glFlush();
        composed->end();
        graphics.finishRender();
    }

    ofCoreEvents& events() override { return coreEvents; }
    std::shared_ptr<ofBaseRenderer>& renderer() override { return currentRenderer; }
    glm::vec2 getWindowSize() override { return {width, height}; }
    int getWidth() override { return width; }
    int getHeight() override { return height; }

private:
    using Clock = std::chrono::steady_clock;
    const std::chrono::nanoseconds interval;
    Clock::time_point nextFrame;
    int width = 0;
    int height = 0;
    CGLContextObj context = nullptr;
    ofCoreEvents coreEvents;
    std::shared_ptr<ofBaseRenderer> currentRenderer;
    std::unique_ptr<ofFbo> composed;
};

} // namespace

void setupEditorSurface(int width, int height, int frameRate) {
    ofSetupOpenGL(std::make_shared<EditorSurface>(frameRate), width, height, OF_WINDOW);
}

} // namespace vosc::macos

#endif
