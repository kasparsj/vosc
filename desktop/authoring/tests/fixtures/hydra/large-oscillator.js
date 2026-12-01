function wave(frequency) {
  let signal = osc(frequency, 0.15, 0.7);
  for (let index = 0; index < 21; index++) {
    signal = signal.rotate(17 + index, 0.003);
  }
  return signal;
}
wave(11).blend(wave(7), 0.35).blend(wave(13), 0.25).blend(wave(17), 0.15).out();
