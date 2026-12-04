// culori with only the colour spaces themes use, instead of every one it knows ("culori" registers them
// all, a large part of the launch bundle). Math happens in sRGB (and linear sRGB, for WCAG contrast), OKLab and OKLCH; HSL, HWB, Lab, LCH
// and the `color()` spaces (display-p3, rec2020, a98-rgb, prophoto-rgb, xyz) stay registered so a theme file may
// still write its colours any way CSS does; only the rarer spaces culori adds beyond CSS are left out.
import {
  modeA98,
  modeHsl,
  modeHwb,
  modeLab,
  modeLch,
  modeLrgb,
  modeOklab,
  modeOklch,
  modeP3,
  modeProphoto,
  modeRec2020,
  modeRgb,
  modeXyz50,
  modeXyz65,
  useMode as registerMode,
} from "culori/fn";

for (const mode of [
  modeRgb,
  modeLrgb,
  modeOklab,
  modeOklch,
  modeHsl,
  modeHwb,
  modeLab,
  modeLch,
  modeP3,
  modeA98,
  modeProphoto,
  modeRec2020,
  modeXyz50,
  modeXyz65,
])
  registerMode(mode);

export {
  converter,
  formatHex,
  formatHex8,
  interpolate,
  parse,
  toGamut,
  wcagContrast,
  type Oklch,
  type Rgb,
} from "culori/fn";
