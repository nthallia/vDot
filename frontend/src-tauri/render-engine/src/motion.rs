//! Motion estimation and in-between frames for the "Optical flow" time interpolation.
//!
//! Motion is measured on a reduced copy of the brightness plane, on a grid of small cells:
//! coarse to fine, by matching a patch around every cell and refining the match with the image
//! gradient. In-between frames are then built at full size by moving both neighbours along the
//! motion that explains each cell best at that moment.

/// Distance between cells, in pixels of the reduced image.
const CELL: usize = 4;
/// Half the size of the patch that is matched around a cell.
const HALF: isize = 4;
/// Replicated border, so that patches may hang over the edge of the picture.
const MARGIN: usize = 24;
/// The reduced image is at most this many pixels wide or high.
const ANALYSIS_SIZE: usize = 960;
/// Price of differing from the neighbouring cells, in brightness steps per pixel of motion.
const SMOOTHNESS: f32 = 1.2;
const REFINEMENTS: usize = 6;

type Vector = (f32, f32);

fn threads() -> usize {
    crate::limits::threads().clamp(1, 16)
}

/// Runs `work(y, row)` for every `row_length` items of `data`, split across the CPU cores.
pub fn for_each_row<T, F>(data: &mut [T], row_length: usize, work: F)
where
    T: Send,
    F: Fn(usize, &mut [T]) + Sync,
{
    if row_length == 0 || data.is_empty() {
        return;
    }
    let rows = data.len().div_ceil(row_length);
    let band = rows.div_ceil(threads()).max(1);
    std::thread::scope(|scope| {
        for (index, rows) in data.chunks_mut(row_length * band).enumerate() {
            let work = &work;
            scope.spawn(move || {
                for (offset, row) in rows.chunks_mut(row_length).enumerate() {
                    work(index * band + offset, row);
                }
            });
        }
    });
}

/// A brightness image with a replicated border.
struct Gray {
    width: usize,
    height: usize,
    stride: usize,
    data: Vec<f32>,
}

impl Gray {
    fn build<F>(width: usize, height: usize, pixel: F) -> Self
    where
        F: Fn(usize, usize) -> f32 + Sync,
    {
        let stride = width + 2 * MARGIN;
        let mut data = vec![0.0; stride * (height + 2 * MARGIN)];
        for_each_row(&mut data, stride, |row, values| {
            let y = row.saturating_sub(MARGIN).min(height - 1);
            for (x, value) in values[MARGIN..MARGIN + width].iter_mut().enumerate() {
                *value = pixel(x, y);
            }
            let (first, last) = (values[MARGIN], values[MARGIN + width - 1]);
            values[..MARGIN].fill(first);
            values[MARGIN + width..].fill(last);
        });
        Self { width, height, stride, data }
    }

    fn halved(&self) -> Self {
        Self::build((self.width / 2).max(1), (self.height / 2).max(1), |x, y| {
            let at = self.index(2 * x as isize, 2 * y as isize);
            (self.data[at]
                + self.data[at + 1]
                + self.data[at + self.stride]
                + self.data[at + self.stride + 1])
                * 0.25
        })
    }

    fn index(&self, x: isize, y: isize) -> usize {
        (y + MARGIN as isize) as usize * self.stride + (x + MARGIN as isize) as usize
    }

    /// Reads the patch around (x, y). Positions are limited so that it stays inside the border.
    fn patch(&self, x: f32, y: f32, out: &mut [f32; 64]) {
        let limit = MARGIN as f32 - HALF as f32 - 2.0;
        let x = x.clamp(-limit, self.width as f32 + limit);
        let y = y.clamp(-limit, self.height as f32 + limit);
        let (left, top) = (x.floor(), y.floor());
        let (fx, fy) = (x - left, y - top);
        let (a, b) = ((1.0 - fx) * (1.0 - fy), fx * (1.0 - fy));
        let (c, d) = ((1.0 - fx) * fy, fx * fy);
        let start = self.index(left as isize - HALF, top as isize - HALF);
        for (row, out) in out.chunks_exact_mut(8).enumerate() {
            let at = start + row * self.stride;
            let upper = &self.data[at..at + 9];
            let lower = &self.data[at + self.stride..at + self.stride + 9];
            for i in 0..8 {
                out[i] = upper[i] * a + upper[i + 1] * b + lower[i] * c + lower[i + 1] * d;
            }
        }
    }
}

fn difference(a: &[f32; 64], b: &[f32; 64]) -> f32 {
    let mut sum = 0.0;
    for i in 0..64 {
        sum += (a[i] - b[i]).abs();
    }
    sum / 64.0
}

/// The brightness of one frame in decreasing sizes.
pub struct Pyramid {
    levels: Vec<Gray>,
    /// Pixels of the frame per pixel of the first level.
    scale: usize,
}

impl Pyramid {
    pub fn new(luma: &[u8], stride: usize, width: usize, height: usize) -> Self {
        let scale = width.max(height).div_ceil(ANALYSIS_SIZE).max(1);
        let (small_width, small_height) = ((width / scale).max(1), (height / scale).max(1));
        let area = (scale * scale) as f32;
        let mut levels = vec![Gray::build(small_width, small_height, |x, y| {
            let mut sum = 0u32;
            for row in y * scale..(y + 1) * scale {
                let start = row * stride + x * scale;
                sum += luma[start..start + scale].iter().map(|&value| value as u32).sum::<u32>();
            }
            sum as f32 / area
        })];
        while levels.len() < 7 {
            let last = &levels[levels.len() - 1];
            if last.width.min(last.height) < 32 {
                break;
            }
            let next = last.halved();
            levels.push(next);
        }
        Self { levels, scale }
    }

    /// Average brightness and contrast.
    fn exposure(&self) -> Exposure {
        let image = self.levels.last().expect("a pyramid has at least one level");
        let (mut sum, mut squares) = (0.0f32, 0.0f32);
        for y in 0..image.height {
            let start = image.index(0, y as isize);
            for value in &image.data[start..start + image.width] {
                sum += value;
                squares += value * value;
            }
        }
        let count = (image.width * image.height) as f32;
        let mean = sum / count;
        (mean, (squares / count - mean * mean).max(0.0).sqrt())
    }

    /// This picture with another brightness and contrast.
    fn exposed(&self, from: Exposure, to: Exposure) -> Self {
        let grade = Grade::between(from, to);
        let levels = self
            .levels
            .iter()
            .map(|image| Gray {
                data: image.data.iter().map(|&value| grade.luma(value)).collect(),
                ..*image
            })
            .collect();
        Self { levels, scale: self.scale }
    }
}

/// Average brightness and contrast of a picture.
type Exposure = (f32, f32);

/// Changes a pixel from one exposure to another.
#[derive(Clone, Copy)]
struct Grade {
    gain: f32,
    offset: f32,
}

impl Grade {
    const NONE: Self = Self { gain: 1.0, offset: 0.0 };

    fn between(from: Exposure, to: Exposure) -> Self {
        let gain = ((to.1 + 1.0) / (from.1 + 1.0)).clamp(0.2, 5.0);
        Self { gain, offset: to.0 - from.0 * gain }
    }

    fn luma(self, value: f32) -> f32 {
        value * self.gain + self.offset
    }

    fn chroma(self, value: f32) -> f32 {
        (value - 128.0) * self.gain + 128.0
    }
}

/// A change of brightness between two frames, from a fade or a flash in the footage.
struct Fade {
    first: Exposure,
    second: Exposure,
    /// The frame with less contrast, brought to the exposure of the other one.
    equalized: Pyramid,
    is_second: bool,
}

/// One motion vector per cell.
#[derive(Clone)]
struct Field {
    columns: usize,
    rows: usize,
    vectors: Vec<Vector>,
}

impl Field {
    fn size_for(image: &Gray) -> (usize, usize) {
        (image.width.div_ceil(CELL), image.height.div_ceil(CELL))
    }

    fn at(&self, column: isize, row: isize) -> Vector {
        let column = column.clamp(0, self.columns as isize - 1) as usize;
        let row = row.clamp(0, self.rows as isize - 1) as usize;
        self.vectors[row * self.columns + column]
    }

    /// The vector of the cell that contains a pixel.
    fn at_pixel(&self, x: f32, y: f32) -> Vector {
        self.at((x / CELL as f32).floor() as isize, (y / CELL as f32).floor() as isize)
    }
}

fn center(cell: usize) -> f32 {
    (cell * CELL + CELL / 2) as f32
}

fn distance(a: Vector, b: Vector) -> f32 {
    (a.0 - b.0).abs() + (a.1 - b.1).abs()
}

/// Lets every cell take over a neighbour's motion where that matches about as well, which
/// removes stray vectors without smearing the edges of moving objects.
fn smooth<F>(field: &Field, cost: F) -> Field
where
    F: Fn(usize, usize, Vector) -> f32 + Sync,
{
    let mut vectors = field.vectors.clone();
    for_each_row(&mut vectors, field.columns, |row, line| {
        for (column, vector) in line.iter_mut().enumerate() {
            let mut around = [(0.0, 0.0); 9];
            for (index, value) in around.iter_mut().enumerate() {
                *value = field.at(
                    column as isize + index as isize % 3 - 1,
                    row as isize + index as isize / 3 - 1,
                );
            }
            if around.iter().all(|&other| distance(other, around[4]) < 0.2) {
                continue;
            }
            let mut best = f32::INFINITY;
            for (index, &candidate) in around.iter().enumerate() {
                if around[..index].iter().any(|&seen| distance(seen, candidate) < 0.1) {
                    continue;
                }
                let spread =
                    around.iter().map(|&other| distance(other, candidate).min(8.0)).sum::<f32>() / 8.0;
                let price = SMOOTHNESS * spread;
                if price >= best {
                    continue;
                }
                let total = price + cost(column, row, candidate);
                if total < best {
                    best = total;
                    *vector = candidate;
                }
            }
        }
    });
    Field { vectors, ..*field }
}

/// Where the content of every cell of `from` went in `to`.
fn track(from: &Pyramid, to: &Pyramid) -> Field {
    let mut coarser: Option<Field> = None;
    for level in (0..from.levels.len()).rev() {
        let (a, b) = (&from.levels[level], &to.levels[level]);
        let (columns, rows) = Field::size_for(a);
        let mut vectors = vec![(0.0, 0.0); columns * rows];
        let start = coarser.as_ref();
        for_each_row(&mut vectors, columns, |row, line| {
            for (column, vector) in line.iter_mut().enumerate() {
                *vector = match_cell(a, b, column, row, start);
            }
        });
        let mut field = Field { columns, rows, vectors };
        for _ in 0..2 {
            field = smooth(&field, |column, row, vector| {
                let (x, y) = (center(column), center(row));
                let (mut here, mut there) = ([0.0; 64], [0.0; 64]);
                a.patch(x, y, &mut here);
                b.patch(x + vector.0, y + vector.1, &mut there);
                difference(&here, &there)
            });
        }
        coarser = Some(field);
    }
    coarser.expect("a pyramid has at least one level")
}

fn match_cell(a: &Gray, b: &Gray, column: usize, row: usize, coarser: Option<&Field>) -> Vector {
    let (x, y) = (center(column), center(row));
    let (mut here, mut there) = ([0.0; 64], [0.0; 64]);
    a.patch(x, y, &mut here);
    let mut best = (0.0, 0.0);
    b.patch(x, y, &mut there);
    // Standing still wins ties, which keeps flat areas and overlays calm.
    let mut best_cost = difference(&here, &there) - 0.3;
    let mut consider = |vector: Vector, there: &mut [f32; 64]| {
        b.patch(x + vector.0, y + vector.1, there);
        let cost = difference(&here, there);
        if cost < best_cost {
            best_cost = cost;
            best = vector;
        }
    };
    match coarser {
        Some(field) => {
            let mut seen = [(f32::NAN, 0.0); 9];
            for index in 0..9isize {
                let (u, v) = field.at(
                    (column / 2) as isize + index % 3 - 1,
                    (row / 2) as isize + index / 3 - 1,
                );
                let vector = (2.0 * u, 2.0 * v);
                if !seen.iter().any(|&other| distance(other, vector) < 0.2) {
                    consider(vector, &mut there);
                }
                seen[index as usize] = vector;
            }
        }
        None => {
            for v in -5..=5 {
                for u in -5..=5 {
                    consider((u as f32, v as f32), &mut there);
                }
            }
        }
    }

    // Follow the image gradient to a fraction of a pixel.
    let at = a.index(x as isize - HALF, y as isize - HALF);
    let (mut gx, mut gy) = ([0.0f32; 64], [0.0f32; 64]);
    let (mut xx, mut xy, mut yy) = (0.0, 0.0, 0.0);
    for i in 0..64 {
        let p = at + (i / 8) * a.stride + i % 8;
        gx[i] = (a.data[p + 1] - a.data[p - 1]) * 0.5;
        gy[i] = (a.data[p + a.stride] - a.data[p - a.stride]) * 0.5;
        xx += gx[i] * gx[i];
        xy += gx[i] * gy[i];
        yy += gy[i] * gy[i];
    }
    // The added weight keeps edges, where only one direction is known, from sliding away.
    let (xx, yy) = (xx + 32.0, yy + 32.0);
    let determinant = xx * yy - xy * xy;
    let first = best;
    let mut vector = best;
    for _ in 0..REFINEMENTS {
        b.patch(x + vector.0, y + vector.1, &mut there);
        let cost = difference(&here, &there);
        if cost < best_cost {
            best_cost = cost;
            best = vector;
        } else if cost > best_cost + 2.0 {
            break;
        }
        let (mut ex, mut ey) = (0.0, 0.0);
        for i in 0..64 {
            let error = there[i] - here[i];
            ex += error * gx[i];
            ey += error * gy[i];
        }
        let step = ((yy * ex - xy * ey) / determinant, (xx * ey - xy * ex) / determinant);
        vector = (vector.0 - step.0, vector.1 - step.1);
        if distance(vector, first) > 6.0 || step.0.abs() + step.1.abs() < 0.02 {
            break;
        }
    }
    best
}

/// The motion between two frames, in both directions.
pub struct Motion {
    forward: Field,
    backward: Field,
    fade: Option<Fade>,
    /// Average difference that the motion leaves.
    left: f32,
    /// The pictures have so little in common that nothing in between makes sense.
    pub is_cut: bool,
}

impl Motion {
    pub fn between(first: &Pyramid, second: &Pyramid) -> Self {
        let motion = Self::measure(first, second);
        let exposures = (first.exposure(), second.exposure());
        let ((mean0, contrast0), (mean1, contrast1)) = exposures;
        let (low, high) = (contrast0.min(contrast1) + 1.0, contrast0.max(contrast1) + 1.0);
        let is_same = (mean0 - mean1).abs() < 2.0 && high / low < 1.04;
        // Frames that match well need no second try. Faded pictures differ little in any case.
        if is_same || motion.left < 0.03 * low {
            return motion;
        }
        let is_second = contrast1 < contrast0;
        let (equalized, retry) = if is_second {
            let equalized = second.exposed(exposures.1, exposures.0);
            let retry = Self::measure(first, &equalized);
            (equalized, retry)
        } else {
            let equalized = first.exposed(exposures.0, exposures.1);
            let retry = Self::measure(&equalized, second);
            (equalized, retry)
        };
        if retry.left / high < 0.8 * motion.left / low {
            let fade = Fade { first: exposures.0, second: exposures.1, equalized, is_second };
            Self { fade: Some(fade), ..retry }
        } else {
            motion
        }
    }

    fn measure(first: &Pyramid, second: &Pyramid) -> Self {
        let (forward, backward) = std::thread::scope(|scope| {
            let forward = scope.spawn(|| track(first, second));
            let backward = track(second, first);
            (forward.join().expect("motion estimation"), backward)
        });
        let (a, b) = (&first.levels[0], &second.levels[0]);
        let (mut moved, mut lost) = (0.0f32, 0usize);
        for row in 0..forward.rows {
            for column in 0..forward.columns {
                let (x, y) = (center(column), center(row));
                let vector = forward.at(column as isize, row as isize);
                let (mut here, mut there) = ([0.0; 64], [0.0; 64]);
                a.patch(x, y, &mut here);
                b.patch(x + vector.0, y + vector.1, &mut there);
                let cost = difference(&here, &there);
                moved += cost;
                lost += usize::from(cost > 20.0);
            }
        }
        let cells = forward.vectors.len();
        let (left, lost) = (moved / cells as f32, lost as f32 / cells as f32);
        let is_cut = left > 18.0 && lost > 0.4;
        Self { forward, backward, fade: None, left, is_cut }
    }
}

/// What a cell of an in-between frame shows: its motion, and how far it can be trusted in the
/// first and second frame. Something that is about to be covered is only seen in the first.
#[derive(Clone, Copy)]
struct Cell {
    vector: Vector,
    seen_first: f32,
    seen_second: f32,
}

/// The motion passing through every cell at the moment `t` between two frames.
fn cells_at(first: &Pyramid, second: &Pyramid, motion: &Motion, t: f32) -> (usize, Vec<Cell>) {
    const LISTED: usize = 3;
    let (columns, rows) = (motion.forward.columns, motion.forward.rows);
    let (a, b) = (&first.levels[0], &second.levels[0]);

    // Move all vectors to where their content is at that moment.
    let mut passing = vec![[(f32::NAN, 0.0); LISTED * 2]; columns * rows];
    for (field, share, sign, offset) in
        [(&motion.forward, t, 1.0, 0), (&motion.backward, 1.0 - t, -1.0, LISTED)]
    {
        for row in 0..rows {
            for column in 0..columns {
                let (u, v) = field.vectors[row * columns + column];
                let x = (center(column) + share * u) / CELL as f32;
                let y = (center(row) + share * v) / CELL as f32;
                if x < 0.0 || y < 0.0 || x >= columns as f32 || y >= rows as f32 {
                    continue;
                }
                let vector = (sign * u, sign * v);
                let list = &mut passing[y as usize * columns + x as usize];
                for slot in list[offset..offset + LISTED].iter_mut() {
                    if slot.0.is_nan() {
                        *slot = vector;
                        break;
                    }
                    if distance(*slot, vector) < 0.25 {
                        break;
                    }
                }
            }
        }
    }

    let cost = |column: usize, row: usize, (u, v): Vector| {
        let (x, y) = (center(column), center(row));
        let (x0, y0) = (x - t * u, y - t * v);
        let (x1, y1) = (x0 + u, y0 + v);
        let (mut one, mut two) = ([0.0; 64], [0.0; 64]);
        a.patch(x0, y0, &mut one);
        b.patch(x1, y1, &mut two);
        // Motion that was really measured there, in one direction or the other.
        let (fu, fv) = motion.forward.at_pixel(x0, y0);
        let (bu, bv) = motion.backward.at_pixel(x1, y1);
        let doubt = distance((fu, fv), (u, v)).min(distance((-bu, -bv), (u, v))).min(6.0);
        difference(&one, &two) + 0.8 * doubt
    };

    let mut vectors = vec![(0.0, 0.0); columns * rows];
    for_each_row(&mut vectors, columns, |row, line| {
        for (column, vector) in line.iter_mut().enumerate() {
            let mut seen = [(f32::NAN, 0.0); 16];
            let mut count = 0;
            let mut best = f32::INFINITY;
            let mut consider = |candidate: Vector| {
                if candidate.0.is_nan()
                    || count == seen.len()
                    || seen[..count].iter().any(|&other| distance(other, candidate) < 0.25)
                {
                    return;
                }
                seen[count] = candidate;
                count += 1;
                let total = cost(column, row, candidate);
                if total < best {
                    best = total;
                    *vector = candidate;
                }
            };
            for &candidate in &passing[row * columns + column] {
                consider(candidate);
            }
            for (dx, dy) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1), (-1, -1), (1, 1), (1, -1), (-1, 1)] {
                let (x, y) = (column as isize + dx, row as isize + dy);
                if x >= 0 && y >= 0 && x < columns as isize && y < rows as isize {
                    for &candidate in &passing[y as usize * columns + x as usize] {
                        consider(candidate);
                    }
                }
            }
            consider((0.0, 0.0));
        }
    });
    let field = smooth(&Field { columns, rows, vectors }, cost);

    let mut cells = vec![Cell { vector: (0.0, 0.0), seen_first: 1.0, seen_second: 1.0 }; columns * rows];
    for_each_row(&mut cells, columns, |row, line| {
        for (column, cell) in line.iter_mut().enumerate() {
            let (u, v) = field.vectors[row * columns + column];
            let (x0, y0) = (center(column) - t * u, center(row) - t * v);
            let forward = motion.forward.at_pixel(x0, y0);
            let (bu, bv) = motion.backward.at_pixel(x0 + u, y0 + v);
            let trust = |error: f32| 1.0 / (1.0 + (error / 1.5).powi(4)) + 0.02;
            *cell = Cell {
                vector: (u, v),
                seen_first: trust(distance(forward, (u, v))),
                seen_second: trust(distance((-bu, -bv), (u, v))),
            };
        }
    });
    (columns, cells)
}

/// One plane of a picture.
#[derive(Clone, Copy)]
pub struct Plane<'a> {
    pub data: &'a [u8],
    pub stride: usize,
    pub width: usize,
    pub height: usize,
}

impl Plane<'_> {
    fn sample(&self, x: f32, y: f32) -> f32 {
        let x = x.clamp(0.0, (self.width - 1) as f32);
        let y = y.clamp(0.0, (self.height - 1) as f32);
        let (left, top) = (x as usize, y as usize);
        let (fx, fy) = (x - left as f32, y - top as f32);
        let right = (left + 1).min(self.width - 1);
        let (upper, lower) = (top * self.stride, (top + 1).min(self.height - 1) * self.stride);
        let one = self.data[upper + left] as f32 * (1.0 - fx) + self.data[upper + right] as f32 * fx;
        let two = self.data[lower + left] as f32 * (1.0 - fx) + self.data[lower + right] as f32 * fx;
        one * (1.0 - fy) + two * fy
    }
}

/// A plane of the picture that is being made.
pub struct Target<'a> {
    pub data: &'a mut [u8],
    pub stride: usize,
}

/// How a pixel is put together: up to four cells, each read from both frames.
#[derive(Clone, Copy)]
struct Recipe {
    count: usize,
    parts: [(Vector, f32, f32); 4],
}

/// Builds the picture at the moment `t` (0 to 1) between two frames. The first plane is
/// brightness; the others may be smaller by whole factors.
pub fn in_between(
    first: &[Plane],
    second: &[Plane],
    pyramids: (&Pyramid, &Pyramid),
    motion: &Motion,
    t: f32,
    targets: &mut [Target],
) {
    let compared = match &motion.fade {
        Some(fade) if fade.is_second => (pyramids.0, &fade.equalized),
        Some(fade) => (&fade.equalized, pyramids.1),
        None => pyramids,
    };
    // Both frames are read at the exposure of this moment, so that places which only one of
    // them shows do not stand out.
    let (grade0, grade1) = motion.fade.as_ref().map_or((Grade::NONE, Grade::NONE), |fade| {
        let now = (
            fade.first.0 + (fade.second.0 - fade.first.0) * t,
            fade.first.1 + (fade.second.1 - fade.first.1) * t,
        );
        (Grade::between(fade.first, now), Grade::between(fade.second, now))
    });
    let (columns, cells) = cells_at(compared.0, compared.1, motion, t);
    let rows = cells.len() / columns;
    let scale = pyramids.0.scale as f32;
    let cell_size = CELL as f32 * scale;
    let (luma0, luma1) = (first[0], second[0]);

    let recipe = |x: usize, y: usize| -> Recipe {
        let gx = (x as f32 + 0.5) / cell_size - 0.5;
        let gy = (y as f32 + 0.5) / cell_size - 0.5;
        let (left, top) = (gx.floor(), gy.floor());
        let (fx, fy) = (gx - left, gy - top);
        let mut result = Recipe { count: 0, parts: [((0.0, 0.0), 0.0, 0.0); 4] };
        let corners = [
            (0, 0, (1.0 - fx) * (1.0 - fy)),
            (1, 0, fx * (1.0 - fy)),
            (0, 1, (1.0 - fx) * fy),
            (1, 1, fx * fy),
        ]
        .map(|(dx, dy, share)| {
            let column = (left as isize + dx).clamp(0, columns as isize - 1) as usize;
            let row = (top as isize + dy).clamp(0, rows as isize - 1) as usize;
            (cells[row * columns + column], share)
        });
        let uniform = corners[1..].iter().all(|(cell, _)| {
            distance(cell.vector, corners[0].0.vector) < 0.6
                && (cell.seen_first - corners[0].0.seen_first).abs() < 0.2
                && (cell.seen_second - corners[0].0.seen_second).abs() < 0.2
        });
        if uniform {
            // One motion, varying gently.
            let (mut u, mut v, mut one, mut two) = (0.0, 0.0, 0.0, 0.0);
            for (cell, share) in corners {
                u += cell.vector.0 * share;
                v += cell.vector.1 * share;
                one += cell.seen_first * share;
                two += cell.seen_second * share;
            }
            let (one, two) = ((1.0 - t) * one, t * two);
            result.parts[0] = ((u * scale, v * scale), one / (one + two), two / (one + two));
            result.count = 1;
            return result;
        }
        let mut total = 0.0;
        for (cell, share) in corners {
            let vector = (cell.vector.0 * scale, cell.vector.1 * scale);
            let (x0, y0) = (x as f32 - t * vector.0, y as f32 - t * vector.1);
            // Trust the motion under which both frames agree on this very pixel.
            let error =
                grade0.luma(luma0.sample(x0, y0)) - grade1.luma(luma1.sample(x0 + vector.0, y0 + vector.1));
            let hidden = 1.0 - cell.seen_first.min(cell.seen_second).min(1.0);
            let share = (share + 0.02) / (1.0 + error * error * 0.04 * (1.0 - 0.8 * hidden));
            let (one, two) = ((1.0 - t) * cell.seen_first, t * cell.seen_second);
            let (one, two) = (share * one / (one + two), share * two / (one + two));
            total += one + two;
            result.parts[result.count] = (vector, one, two);
            result.count += 1;
        }
        for part in result.parts.iter_mut() {
            part.1 /= total;
            part.2 /= total;
        }
        result
    };

    for (index, target) in targets.iter_mut().enumerate() {
        let (a, b) = (first[index], second[index]);
        let across = (luma0.width as f32 / a.width as f32).round().max(1.0) as usize;
        let down = (luma0.height as f32 / a.height as f32).round().max(1.0) as usize;
        let used = target.stride * a.height;
        let graded = |grade: Grade, value: f32| {
            if index == 0 { grade.luma(value) } else { grade.chroma(value) }
        };
        let length = target.data.len().min(used);
        for_each_row(&mut target.data[..length], target.stride, |y, line| {
            for (x, pixel) in line.iter_mut().take(a.width).enumerate() {
                let recipe = recipe(x * across, y * down);
                let mut value = 0.5;
                for &((u, v), one, two) in &recipe.parts[..recipe.count] {
                    let (u, v) = (u / across as f32, v / down as f32);
                    let (x0, y0) = (x as f32 - t * u, y as f32 - t * v);
                    if one > 0.002 {
                        value += one * graded(grade0, a.sample(x0, y0));
                    }
                    if two > 0.002 {
                        value += two * graded(grade1, b.sample(x0 + u, y0 + v));
                    }
                }
                *pixel = value as u8;
            }
        });
    }
}
