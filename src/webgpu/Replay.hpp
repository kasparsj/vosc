#pragma once

#include <utility>

namespace scene { struct File; }

namespace webgpu {

int runSceneReplay(const scene::File& file, unsigned int oscPort, int fps, std::pair<int, int> size);

} // namespace webgpu
