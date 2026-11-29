setFunction({
  name: "echoArithmetic",
  type: "color",
  inputs: [{ name: "red", type: "float", default: 17 }],
  glsl: `
    vec3 delta = vec3(red, 31.0, 47.0) / 255.0;
    return vec4(fract(_c0.rgb + delta), min(_c0.a + 13.0 / 255.0, 1.0));
  `,
});

src(o0).echoArithmetic(17).blend(src(o0).echoArithmetic(37), param("red", 0)).out(o0);
