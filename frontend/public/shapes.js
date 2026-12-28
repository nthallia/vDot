// Drawings of the welcome and splash screens.
//
// Large shapes in an SVG or an image get visible steps along their edges, because the graphics card
// smooths them with only a few tones. A canvas that is drawn by the processor (willReadFrequently)
// at the exact pixel size of the screen has fine edges.

/** Calls `draw(context, width, height)`, in CSS pixels, now and whenever its size or the theme changes. */
function keepPainted(canvas, draw) {
    let width = 0;
    let height = 0;
    const paint = () => {
        if (!width || !height) return;
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        const scale = width / canvas.clientWidth;
        context.scale(scale, scale);
        draw(context, width / scale, height / scale);
    };
    new ResizeObserver(([entry]) => {
        ({ inlineSize: width, blockSize: height } = entry.devicePixelContentBoxSize[0]);
        paint();
    }).observe(canvas, { box: "device-pixel-content-box" });
    new MutationObserver(paint).observe(document.body, { attributeFilter: ["data-theme", "data-colorblind"] });
}

/** The V of the logo in an area of 225 x 271, without its dot. */
const LOGO_V = new Path2D(
    "M251.5 258.8C278.7 203.0 300.2 155.1 307.1 145.3C313.4 136.3 318.0 129.4 334.0 129.4C352.5 129.4 363.9 143.3 363.9 159.0C363.9 184.0 287.5 336.9 272.9 357.2C268.3 363.7 259.5 369.8 251.5 369.8C243.5 369.8 234.7 363.7 230.0 357.2C215.5 336.9 139.1 184.0 139.1 159.0C139.1 143.3 150.5 129.4 168.9 129.4C184.9 129.4 189.6 136.3 195.9 145.3C202.7 155.1 224.2 203.0 251.5 258.8Z",
);
for (const canvas of document.querySelectorAll(".logo-v")) {
    keepPainted(canvas, (context, width) => {
        context.scale(width / 225, width / 225);
        context.translate(-139, -129);
        context.fillStyle = getComputedStyle(canvas).color;
        context.fill(LOGO_V);
    });
}
