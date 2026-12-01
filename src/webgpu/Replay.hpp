#pragma once

namespace scene { struct File; }

namespace webgpu {

int runSceneReplay(const scene::File& file, unsigned int oscPort, int fps);

} // namespace webgpu
