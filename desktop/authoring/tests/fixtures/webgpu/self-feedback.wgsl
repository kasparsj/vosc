@group(0) @binding(2) var previous: texture_2d<f32>;

fn control_delta() -> vec3u {
    return vec3u(0u);
}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let pixel = vec2u(position.xy);
    let size = textureDimensions(previous);
    let quadrant = select(0u, 1u, pixel.x * 2u >= size.x)
        + select(0u, 2u, pixel.y * 2u >= size.y);
    let prior = textureLoad(previous, vec2i(pixel), 0);
    let prior_bytes = vec3u(round(prior.rgb * 255.0));
    let alpha_seed = select(0u, 79u, quadrant == 3u && prior.a == 0.0);
    let increment = vec3u(17u, 29u, 43u) + quadrant * vec3u(6u, 8u, 12u);
    let bytes = (prior_bytes + increment + vec3u(0u, 0u, alpha_seed) + control_delta()) % 256u;
    return vec4f(vec3f(bytes) / 255.0, 1.0);
}
