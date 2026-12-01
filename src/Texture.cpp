#include "Texture.h"
#include "SketchTex.h"
#include "Config.h"
#include "Layer.h"
#include "VariablePool.h"
#include "Args.h"
#include "tex/ImageTex.h"
#include "tex/Tex.h"
#include "tex/ShaderTex.h"
#include "tex/ShaderPingPongTex.h"
#include "shader/ShaderPass.h"
#include "shader/ShaderPool.h"
#include <algorithm>
#include <cctype>
#include <cmath>
#include <limits>
#include <string_view>

namespace {
const char* textureFileType(const std::string& source, bool isURL) {
    auto extension = ofFile(source).getExtension();
    std::transform(extension.begin(), extension.end(), extension.begin(),
                   [](unsigned char ch) { return std::tolower(ch); });
    if (extension == "frag") return "shader";
    if (extension == "jpg" || extension == "jpeg" || extension == "png") return "image";
    if (extension == "mov" || extension == "mp4") return "video";
    if (extension == "hpv") return "hpv";
    if (extension == "html" || isURL) return "html";
    return nullptr;
}

vector<float> textureArguments(const ofxOscMessage& message, int sourceIndex) {
    vector<float> args;
    for (int i = sourceIndex + 1; i < message.getNumArgs(); ++i) {
        args.push_back(message.getArgAsFloat(i));
    }
    return args;
}
}

#ifdef VOSC_MINIMAL_BUILD
std::string Texture::excludedBackend(const std::string& source, bool choosing) {
    std::string type;
    const bool isURL = !choosing && Args::isURL(source);
    const auto separator = source.find(':');
    if (!isURL && separator != std::string::npos) {
        type = source.substr(0, separator);
    } else if (choosing) {
        type = source;
    } else if (const auto* fileType = textureFileType(source, isURL)) {
        type = fileType;
    }
    if (type == "html") return "HTML/Ultralight textures";
    if (type == "hpv") return "HPV textures";
    if (type == "gv") return "GV textures";
    return {};
}
#endif

void Texture::load(string source, const vector<float>& args) {
    _unload();
    const bool isURL = Args::isURL(source);
    if (!isURL && source.find(':') != string::npos) {
        tex = BaseTex::factory(source, args);
    } else if (const auto* type = textureFileType(source, isURL)) {
        tex = BaseTex::factory(type, source, args);
    } else if (Args::isHexColor(source)) {
        const ofFloatColor color = Args::parseHexColor(source);
        tex = BaseTex::factory("color", "color", {color.r, color.g, color.b, color.a});
    } else if (SketchTex::exists(source)) {
        tex = BaseTex::factory("sketch", source, args);
    }
    if (tex == nullptr && source != "") {
        ofLogError() << ("invalid source: " + source);
    }
}

void Texture::loadSceneAsset(const std::string& path, bool feedback) {
    _unload();
    tex = BaseTex::factory(feedback ? "shader_pp" : "image", path, {});
}

void Texture::load(const ofxOscMessage &m, int arg) {
    const auto source = m.getArgAsString(arg);
    load(source, textureArguments(m, arg));
}

bool Texture::loadOscSource(const ofxOscMessage& m, int sourceIndex) {
    const auto source = m.getArgAsString(sourceIndex);
    const auto separator = source.find(':');
    const bool explicitImage = source.starts_with("image:") && separator + 1 < source.size();
    const auto path = explicitImage ? source.substr(separator + 1) : source;
    const auto* type = separator == string::npos ? textureFileType(source, false) : nullptr;
    const bool localImage = (explicitImage || (type && std::string_view(type) == "image")) &&
        !path.starts_with("http://") && !path.starts_with("https://");
    if (!localImage) {
        // Preserve the /tex command bookkeeping for layer and shared sources.
        if (sourceIndex == 1) oscCommand("/tex", m);
        else load(m, sourceIndex);
        return true;
    }

    auto candidate = make_shared<ImageTex>(path, textureArguments(m, sourceIndex));
    if (!candidate->loadImage()) return false;
    _unload();
    tex = std::move(candidate);
    return true;
}

void Texture::loadData(const ofxOscMessage &m, int arg) {
    if (tex == nullptr) {
        vector<float> args;
        tex = make_shared<Tex>("loadData", args);
    }
    shared_ptr<Variable<ofFloatColor>> var = make_shared<Variable<ofFloatColor>>();
    var->set(m, arg);
    var->update();
    tex->update(data);
#if ALLOW_TEX_2D_ARRAY
    if (tex->getTexture().getDepth() > 0) {
        tex->getTexture().loadData(var->getVec());
    }
    else {
#endif
        tex->getTexture().loadData(var->asBufferObject(), GL_RGBA, GL_FLOAT);
#if ALLOW_TEX_2D_ARRAY
    }
#endif
    var = nullptr;
}

void Texture::choose(const ofxOscMessage& m) {
    string type = m.getNumArgs() > 1 ? m.getArgAsString(1) : "";
    if (type == "image" && m.getNumArgs() > 2 && m.getArgType(2) == OFXOSC_TYPE_STRING) {
        const int count = m.getNumArgs() - 2;
        if (count > 64) {
            ofLogError() << "/tex/choose image pool exceeds 64 paths";
            return;
        }
        for (int i = 2; i < m.getNumArgs(); ++i) {
            const auto candidate = m.getArgAsString(i);
            const auto extension = ofToLower(ofFilePath::getFileExt(candidate));
            if (m.getArgType(i) != OFXOSC_TYPE_STRING || !ofFilePath::isAbsolute(candidate) ||
                (extension != "jpg" && extension != "jpeg" && extension != "png") || !ofFile(candidate).isFile()) {
                ofLogError() << "/tex/choose expects existing absolute image paths";
                return;
            }
        }
        const int index = std::min(count - 1, static_cast<int>(ofRandom(count)));
        _unload();
        tex = BaseTex::factory("image", m.getArgAsString(index + 2), {});
        return;
    }
    vector<float> args;
    for (int i=2; i<m.getNumArgs(); i++) {
        args.push_back(m.getArgAsFloat(i));
    }
    _unload();
    tex = chooseTex(type, args);
    if (tex == nullptr) {
        ofLogError() << ("chooseTex: invalid source type " + type);
    }
}

shared_ptr<BaseTex> Texture::chooseTex(string type, const vector<float>& args) {
    if (type == "") {
#ifdef VOSC_MINIMAL_BUILD
        vector<string> available;
        for (const auto& entry : SourceMap) {
            if (excludedBackend(entry.first, true).empty()) available.push_back(entry.first);
        }
        type = available.at(static_cast<size_t>(ofRandom(available.size())));
#else
        auto it = SourceMap.begin();
        advance(it, int(ofRandom(SourceMap.size())));
        type = it->first;
#endif
    }
    return BaseTex::factory(type, args);
}

void Texture::_unload() {
#if VOSC_OPERATOR_UI
    ++sourceRevision;
#endif
    if (std::dynamic_pointer_cast<ShaderPingPongTex>(tex)) ShaderPingPongTex::invalidateFeedbackGeneration();
    feedbackSetupPending = false;
    frames.clear();
    frames.resize(numFrames);
    tex = nullptr;
    needsUpdate = true;
}

void Texture::unload() {
    _unload();
    vars.clear();
    VariablePool::cleanup(_id);
}

void Texture::reload() {
    if (tex != nullptr) {
#if VOSC_OPERATOR_UI
        ++sourceRevision;
#endif
        tex->reload();
    }
    else {
        ofLog() << "cannot reload layer";
    }
}

void Texture::clear() {
    if (tex != nullptr) {
        tex->clear();
    }
    else {
        ofLog() << "cannot clear layer";
    }
}

void Texture::update(const vector<TidalNote> &notes) {
    if (feedbackSetupPending || (isStatic && !needsUpdate)) return;
    needsUpdate = false;

    if (isLoaded()) {
        data.update(notes);
        // tex->update(data) updates the tex member's texture:
        // - ShaderTex: renders shader to FBO, updating fbo.getTexture()
        // - VideoTex: calls videoPlayer.update(), updating video frame
        // - ImageTex: only loads if not loaded (static content)
        // - Tex: only allocates if needed (static content)
        tex->update(data);
        if (!tex->startupFailure().empty()) return;
        if (auto feedback = std::dynamic_pointer_cast<ShaderPingPongTex>(tex)) {
            if (!feedback->firstUpdateComplete()) return;
        }
        
        // Apply shader passes
        ofTexture* render = &tex->getTexture();
        for (auto& pass : passes) {
            pass->update(*render, data);
            render = &pass->getTexture();
        }
        
        // if var->size() > 1
        // make a loop to draw the tex into a parent
        
        if (looper) {
            looper->swapBuffers(/*forceSwap*/);
            if (tex->isFrameNew()){
                looper->addFrame(tex->getPixels());
            }
            looper->update();
        }
        
        if (numFrames > 1) {
            drawFrame();
        }
    }
}

void Texture::oscCommand(const string& command, const ofxOscMessage& m) {
    if (std::dynamic_pointer_cast<ShaderPingPongTex>(tex)) ShaderPingPongTex::invalidateFeedbackGeneration();
    if (command == "/tex") {
        load(m);
    }
    else if (command == "/tex/data") {
        loadData(m);
    }
    else if (command == "/tex/choose") {
        choose(m);
    }
    else if (command == "/tex/reload") {
        reload();
    }
    else if (command == "/tex/unload") {
        unload();
    }
    else if (command == "/tex/clear") {
        clear();
    }
    else if (command == "/tex/seek") {
        setVar("timePct", m, 1);
    }
    else if (command == "/tex/set") {
        string method = m.getArgAsString(1);
        if (method == "textureWrap" || method == "wrapMode" || method == "wrapModeHorizontal" || method == "wrapModeVertical") {
            if (method == "wrapModeHorizontal" || method == "wrapModeVertical") {
                // todo: implement
            }
            else {
                GLint wrapModeHorizontal, wrapModeVertical;
                if (m.getNumArgs() > 3) {
                    wrapModeHorizontal = m.getArgAsInt(2);
                    wrapModeVertical = m.getArgAsInt(3);
                }
                else {
                    wrapModeHorizontal = m.getArgAsInt(2);
                    wrapModeVertical = m.getArgAsInt(2);
                }
                if (tex && getNumTextures() > 0 && getTexture().isAllocated())
                    getTexture().setTextureWrap(wrapModeHorizontal, wrapModeVertical);
                data.setTextureWrap(wrapModeHorizontal, wrapModeVertical);
            }
        }
        else if (method == "numFrames") {
            setNumFrames(m.getArgAsInt(2));
        }
        // todo: BaseTex also has isStatic and needsUpdate, expose these as well
        else if (method == "static") {
            isStatic = m.getArgAsBool(2);
        }
        else if (method == "needsUpdate") {
            needsUpdate = m.getArgAsBool(2);
        }
        else {
            data.oscCommand(command, m);
        }
    }
    else if (command == "/tex/looper") {
        setLooper(m);
    }
    else if (command == "/tex/color") {
        setVar("color", m);
    }
    else if (command == "/tex/tint") {
//        // todo: there is no way to multiply tints, therefore texture tint is disabled temporarily
//        setVar("tint", m);
        ofLogError() << "/tex/tint is disabled. Use /layer/tint.";
    }
    else if (command == "/tex/speed") {
        setVar("speed", m);
    }
    else if (command == "/tex/var" || command == "/tex/uniform") {
        string name = m.getArgAsString(1);
        setVar(name, m, 2);
    }
    else if (command == "/tex/var/lifo") {
        string name = m.getArgAsString(1);
        float value = m.getArgAsFloat(2);
        // todo: should check type is float
        if (hasVar(name)) {
            int maxLen = m.getArgAsInt(3);
            vector<float>& values = getVarVec(name);
            values.push_back(value);
            if (values.size() > maxLen) {
                values.erase(values.begin());
            }
        }
        else {
            setVar(name, value);
        }
    }
    else if (command.substr(0, 12) == "/tex/shader") {
        // Forward shader commands to the tex object if it's based on Shader
        if (!hasShader()) {
            ofLogError() << "Texture::oscCommand: tex is not a Shader-based texture, cannot forward shader command: " << command;
        }
        else {
            shared_ptr<Shader> shaderTex = std::dynamic_pointer_cast<Shader>(tex);
            // Transform "/tex/shader/..." to "/shader/..."
            string shaderCommand = "/shader" + command.substr(11);
            shaderTex->oscCommand(shaderCommand, m);
            return;
        }
    }
    else if (command == "/tex/passes") {
        auto idx = 1;
        while (idx < m.getNumArgs()) {
            string shaderName = m.getArgAsString(idx);
            shared_ptr<Shader> shader = ShaderPool::getShared(shaderName, true);
            if (shader->isLoaded() || shader->load(shaderName)) {
                shared_ptr<ShaderPass> pass = make_shared<ShaderPass>(shader);
                passes.push_back(pass);
            }
            else {
                ofLogError() << "Texture::oscCommand: Could not load shader: " << shaderName;
            }
            idx++;
        }
    }
    else {
        data.oscCommand(command, m);
    }
}

void Texture::drawFrame() {
    curFbo = (curFbo + 1) % frames.size();
    ofFbo& fbo = frames[curFbo];
    if (!fbo.isAllocated()) {
        // todo: should frame fboSettings be different or same?
        data.allocate(fbo);
    }
    fbo.begin();
    ofClear(0, 0, 0, 0);
    texDraw(glm::vec2(0, 0), data.getSize());
    fbo.end();
}

void Texture::draw(Layer& layer) {
    if (feedbackSetupPending) return;
    if (auto feedback = std::dynamic_pointer_cast<ShaderPingPongTex>(tex))
        if (!feedback->firstUpdateComplete()) return;
    const glm::vec3& pos = layer.getVarVec3("pos");
    const glm::vec2& size = layer.data.getSize();
    if (isLoaded() && layer.delay == 0) {
        texDraw(pos, size);
        data.afterDraw(vars);
    }
    else if (hasTexture(layer.delay)) {
        // todo: there is no way to multiply tints, therefore texture tint is disabled temporarily
        //ofPushStyle();
        //ofSetColor(getVarColor("tint"));
        const ofTexture& tex = getTexture(layer.delay);
        if (data.aspectRatio) {
            if (tex.getWidth() > tex.getHeight()) {
                tex.draw(pos, size.x, size.x/tex.getWidth() * tex.getHeight());
            }
            else {
                tex.draw(pos, size.y/tex.getHeight() * tex.getWidth(), size.y);
            }
        }
        else {
            tex.draw(pos, size.x, size.y);
        }
        //ofPopStyle();
    }
}

void Texture::texDraw(const glm::vec2& pos, const glm::vec2 size) {
    // todo: there is no way to multiply tints, therefore texture tint is disabled temporarily
    //ofPushStyle();
    //ofSetColor(getVarColor("tint"));
    if (!looper) {
        tex->draw(pos, size);
    }
    else {
        looper->draw(pos.x, pos.y, size.x, size.y);
    }
    //ofPopStyle();
}

void Texture::setNumFrames(int value) {
    numFrames = value;
    frames.resize(numFrames);
}

void Texture::reset() {
    if (tex != nullptr) {
        tex->reset();
    }
    vars.clear();
    VariablePool::cleanup(_id);
    setVar("size", glm::vec3());
    setVar("speed", 1.f);
    setVar("color", ofFloatColor(1.f, 1.f));
    setVar("tint", ofFloatColor(1.f, 1.f));
    setVar("timePct", 0.f);
    // todo: who cleans up?
    looper.reset();
}

const ofFbo& Texture::getFrame(int delay) const {
    int i = curFbo - delay;
    while (i<0) i += frames.size();
    return frames[MIN(frames.size()-1, i)];
}

ofFbo& Texture::getFrame(int delay) {
    int i = curFbo - delay;
    while (i<0) i += frames.size();
    return frames[MIN(frames.size()-1, i)];
}

bool Texture::hasTexture(int delay) const {
    if (numFrames <= 1) {
        return isLoaded() && tex->getTexture().isAllocated();
    }
    if (curFbo < 0) return false;
    const ofFbo& fbo = getFrame(delay);
    return fbo.isAllocated() && fbo.getTexture().isAllocated();
}

const ofTexture& Texture::getSingleFrameTexture(int att) const {
    if (!looper) {
        return passes.empty() ? tex->getTexture(att) : passes.back()->getTexture();
    }
    else {
        return looper->getFbo().getTexture(att);
    }
}

ofTexture& Texture::getSingleFrameTexture(int att) {
    if (!looper) {
        return passes.empty() ? tex->getTexture(att) : passes.back()->getTexture();
    }
    else {
        return looper->getFbo().getTexture(att);
    }
}

const ofTexture& Texture::getTexture(int delay, int att) const {
    if (numFrames <= 1) {
        return getSingleFrameTexture(att);
    }
    return getFrame(delay).getTexture(att);
}

ofTexture& Texture::getTexture(int delay, int att) {
    if (numFrames <= 1) {
        return getSingleFrameTexture(att);
    }
    return getFrame(delay).getTexture(att);
}

int Texture::getNumTextures(int delay) const {
    if (numFrames <= 1) {
        if (!looper) {
            return tex->getNumTextures();
        }
        else {
            return looper->getFbo().getNumTextures();
        }
    }
    return getFrame(delay).getNumTextures();
}

ofPixels& Texture::getPixels() const {
    return tex->getPixels();
}

void Texture::setLooper(const ofxOscMessage& m) {
    if (m.getNumArgs() < 2) {
        ofLogError() << "/tex/looper expects at least one parameter: " << m;
        return;
    }
    if (m.getArgAsFloat(1) == 0) {
        looper.reset();
    }
    else {
        float maxDuration = m.getArgAsFloat(1);
        int fps = m.getNumArgs() > 2 ? m.getArgAsInt(2) : 30;
        int speed = m.getNumArgs() > 3 ? m.getArgAsInt(3) : 2.0;
        if (speed == 0) {
            ofLogError() << "/tex/looper playback speed cannot be zero";
            return;
        }
        const float recordingRate = static_cast<float>(fps) / static_cast<float>(speed);
        if (!std::isfinite(recordingRate) ||
            static_cast<double>(recordingRate) < std::numeric_limits<int>::min() ||
            static_cast<double>(recordingRate) > std::numeric_limits<int>::max()) {
            ofLogError() << "/tex/looper has an unrepresentable recording rate";
            return;
        }
        if (!looper) {
            looper = std::unique_ptr<ofxLooper>(new ofxLooper());
            // setup() calls setFps() before setPlaySpeed(); seed its divisor first.
            looper->setPlaySpeed(speed);
            looper->setup(maxDuration, fps, speed);
        }
        else {
            const float intermediateRate = static_cast<float>(fps) / looper->getPlaySpeed();
            if (!std::isfinite(intermediateRate) ||
                static_cast<double>(intermediateRate) < std::numeric_limits<int>::min() ||
                static_cast<double>(intermediateRate) > std::numeric_limits<int>::max()) {
                ofLogError() << "/tex/looper has an unrepresentable intermediate recording rate";
                return;
            }
            looper->setMaxDuration(maxDuration);
            looper->setFps(fps);
            looper->setPlaySpeed(speed);
        }
    }

}

bool Texture::hasShader() const {
    if (tex == nullptr) return false;
    return std::dynamic_pointer_cast<ShaderTex>(tex) != nullptr;
}
