//! Small code-drawn envelope with an unread badge, legible at tray sizes.
use tauri::image::Image;

pub fn image(unread: i64) -> Image<'static> {
    let mut pixels = vec![0u8; 32 * 32 * 4];
    let mut dot = |x: usize, y: usize, color: [u8; 4]| {
        if x < 32 && y < 32 {
            pixels[(y * 32 + x) * 4..(y * 32 + x) * 4 + 4].copy_from_slice(&color);
        }
    };
    let ink = if cfg!(target_os = "macos") {
        [0, 0, 0, 255]
    } else {
        [135, 156, 166, 255]
    };
    for x in 3..29 {
        for w in 0..2 {
            dot(x, 7 + w, ink);
            dot(x, 24 - w, ink);
        }
    }
    for y in 7..25 {
        for w in 0..2 {
            dot(3 + w, y, ink);
            dot(28 - w, y, ink);
        }
    }
    for x in 5..27 {
        let y = 9 + (x - 5).min(26 - x) / 2;
        dot(x, y, ink);
        dot(x, y + 1, ink);
    }
    if unread > 0 && !cfg!(target_os = "macos") {
        for y in 17..32 {
            for x in 12..32 {
                dot(x, y, [188, 39, 53, 255]);
            }
        }
        let label = label(unread);
        for (index, c) in label.chars().enumerate() {
            let rows = glyph(c);
            let left = 22 - label.len() * 2 + index * 4;
            for (y, row) in rows.iter().enumerate() {
                for x in 0..3 {
                    if row & (1 << (2 - x)) != 0 {
                        dot(left + x, 22 + y, [255, 255, 255, 255]);
                    }
                }
            }
        }
    }
    Image::new_owned(pixels, 32, 32)
}

/// The count as a badge shows it: up to 99, then "99+".
fn label(unread: i64) -> String {
    if unread > 99 {
        "99+".into()
    } else {
        unread.to_string()
    }
}

/// A 3×5 pixel digit, one row per entry, its three columns in the low bits; a plus otherwise.
fn glyph(c: char) -> [u8; 5] {
    match c {
        '0' => [7, 5, 5, 5, 7],
        '1' => [2, 6, 2, 2, 7],
        '2' => [7, 1, 7, 4, 7],
        '3' => [7, 1, 7, 1, 7],
        '4' => [5, 5, 7, 1, 1],
        '5' => [7, 4, 7, 1, 7],
        '6' => [7, 4, 7, 5, 7],
        '7' => [7, 1, 1, 1, 1],
        '8' => [7, 5, 7, 5, 7],
        '9' => [7, 5, 7, 1, 7],
        _ => [0, 2, 7, 2, 0],
    }
}

/// The unread badge Windows lays over the taskbar button (macOS and Linux draw their own from
/// the count): a red disc with the count in white, or nothing when all is read.
#[cfg(any(target_os = "windows", test))]
pub fn badge(unread: i64) -> Option<Image<'static>> {
    const SIZE: usize = 32;
    if unread <= 0 {
        return None;
    }
    let mut pixels = vec![0u8; SIZE * SIZE * 4];
    let center = (SIZE as f32 - 1.0) / 2.0;
    for y in 0..SIZE {
        for x in 0..SIZE {
            let distance = ((x as f32 - center).powi(2) + (y as f32 - center).powi(2)).sqrt();
            // Antialiased edge: full inside, fading over the last pixel.
            let alpha = (SIZE as f32 / 2.0 - distance).clamp(0.0, 1.0);
            if alpha > 0.0 {
                let at = (y * SIZE + x) * 4;
                pixels[at..at + 4].copy_from_slice(&[219, 52, 52, (alpha * 255.0) as u8]);
            }
        }
    }
    let label = label(unread);
    // One digit large, two or "99+" smaller so they stay inside the disc.
    let scale = if label.len() == 1 { 3 } else { 2 };
    let width = label.len() * 3 * scale + (label.len() - 1) * scale;
    let (left, top) = ((SIZE - width) / 2, (SIZE - 5 * scale) / 2);
    for (index, c) in label.chars().enumerate() {
        let x0 = left + index * 4 * scale;
        for (row, bits) in glyph(c).iter().enumerate() {
            for column in 0..3 {
                if bits & (1 << (2 - column)) == 0 {
                    continue;
                }
                for dy in 0..scale {
                    for dx in 0..scale {
                        let (x, y) = (x0 + column * scale + dx, top + row * scale + dy);
                        let at = (y * SIZE + x) * 4;
                        pixels[at..at + 4].copy_from_slice(&[255, 255, 255, 255]);
                    }
                }
            }
        }
    }
    Some(Image::new_owned(pixels, SIZE as u32, SIZE as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn badge_is_absent_when_all_is_read_and_fits_the_disc_otherwise() {
        assert!(badge(0).is_none());
        assert!(badge(-1).is_none());
        for unread in [1, 9, 42, 99, 100, 12_345] {
            let image = badge(unread).expect("a badge for unread mail");
            assert_eq!((image.width(), image.height()), (32, 32));
            let rgba = image.rgba();
            let white = rgba
                .chunks(4)
                .filter(|p| p == &[255, 255, 255, 255])
                .count();
            assert!(white > 0, "{unread} draws its digits");
            // Corners stay clear: the disc is round and the digits sit inside it.
            for (x, y) in [(0, 0), (31, 0), (0, 31), (31, 31)] {
                assert_eq!(rgba[(y * 32 + x) * 4 + 3], 0, "{unread} corner {x},{y}");
            }
        }
    }

    #[test]
    fn labels_cap_at_ninety_nine() {
        assert_eq!(label(7), "7");
        assert_eq!(label(99), "99");
        assert_eq!(label(100), "99+");
    }
}
