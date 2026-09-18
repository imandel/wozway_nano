
test('the camera reports its own lens geometry, and it is not what we assumed', async () => {
    const { parseLensOffset, lensGeometryForPreview } = await import('../frontend/projection-math.js');
    // Read from an X5 on firmware v1.11.10.
    const real = '2_2652.627_2713.410_2682.850_-0.258_0.136_89.376_2652.890_8088.130_2715.940_0.165_0.035_91.062_10752_5376_1137';
    const parsed = parseLensOffset(real);
    expect(parsed.width).toBe(10752);
    expect(parsed.height).toBe(5376);
    expect(parsed.lenses[0]).toMatchObject({ radius: 2652.627, cx: 2713.41, cy: 2682.85 });
    expect(parsed.lenses[1].cx).toBe(8088.13);

    // Scaled into the 1280x640 packed preview the browser actually receives.
    // Fractions of the packed frame: congestion control rescales the stream mid-session.
    const geometry = lensGeometryForPreview(real);
    expect(geometry[0].cx).toBeCloseTo(0.2524, 4);
    expect(geometry[0].cy).toBeCloseTo(0.4990, 4);
    expect(geometry[0].radius).toBeCloseTo(0.2467, 4);
    expect(geometry[1].cx).toBeCloseTo(0.7522, 4);
    // The same fractions serve every negotiated size, which pixels could not.
    for (const width of [1280, 960, 640])
        expect(geometry[0].cx * width).toBeCloseTo(2713.41 * width / 10752, 3);
    // Our shader assumed a centred circle of radius 320: wrong by 3px of centre and 4px of radius,
    // and the two lenses are not even centred alike.
    // 0.6% of frame height apart: small, but the two lenses are not centred alike.
    expect(Math.abs(geometry[0].cy - geometry[1].cy) * 640).toBeGreaterThan(3);

    // Anything we do not recognise yields nothing rather than a confidently wrong picture.
    expect(parseLensOffset('3_1_2_3')).toBeNull();
    expect(parseLensOffset('')).toBeNull();
    expect(parseLensOffset('2_x_y_z_1_2_3_4_5_6_7_8_9_100_50')).toBeNull();
    expect(parseLensOffset(null)).toBeNull();
    expect(lensGeometryForPreview("nonsense")).toBeNull();
});
