/** bun assets/banner.ts: draws banner-light.svg and banner-dark.svg. */
const GLYPHS: Record<string, string[]> = {
	n: [".....", ".....", "####.", "#...#", "#...#", "#...#", "#...#"],
	e: [".....", ".....", ".###.", "#...#", "#####", "#....", ".####"],
	t: [".#...", ".#...", "####.", ".#...", ".#...", ".#...", "..##."],
	b: ["#....", "#....", "####.", "#...#", "#...#", "#...#", "####."],
	u: [".....", ".....", "#...#", "#...#", "#...#", "#...#", ".####"],
};
const WORD = "netbun";
const ROWS = 7;
const WIDTH = 880;
const HEIGHT = 250;
const STEP = 16;
const DOT = 12;

const themes = {
	light: {
		ink: "#1b1a18",
		accent: "#c2703d",
		muted: "#77716a",
		faint: "#e6e1da",
	},
	dark: {
		ink: "#f3ede4",
		accent: "#e39a68",
		muted: "#9b948b",
		faint: "#4d4740",
	},
};

const columns = WORD.length * 6 - 1;
const left = (WIDTH - (columns * STEP - (STEP - DOT))) / 2;
const top = 34;

for (const [name, { ink, accent, muted, faint }] of Object.entries(themes)) {
	const dots: string[] = [];
	[...WORD].forEach((letter, index) => {
		const glyph = GLYPHS[letter] as string[];
		for (let y = 0; y < ROWS; y++) {
			for (let x = 0; x < 5; x++) {
				const on = glyph[y]?.[x] === "#";
				if (!on) continue;
				const px = left + (index * 6 + x) * STEP;
				const fill = index < 3 ? ink : accent;
				dots.push(
					`<rect x="${px}" y="${top + y * STEP}" width="${DOT}" height="${DOT}" rx="3" fill="${fill}"/>`,
				);
			}
		}
	});

	// The route of a request: fetch, proxy, target.
	const y = 196;
	const right = WIDTH - left;
	const stops = [
		[left + 6, left, "start", "fetch / WebSocket"],
		[WIDTH / 2, WIDTH / 2, "middle", "socks5  http  https"],
		[right - 6, right, "end", "target"],
	] as const;
	const route = [
		`<path d="M${left + 6} ${y}H${right - 6}" stroke="${faint}" stroke-width="2"/>`,
		...stops.map(([x, textX, anchor, label], i) => {
			const proxy = i === 1;
			return `<circle cx="${x}" cy="${y}" r="6" fill="${proxy ? accent : ink}"/><text x="${textX}" y="${y + 32}" text-anchor="${anchor}" fill="${muted}" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="14" xml:space="preserve">${label}</text>`;
		}),
	];

	await Bun.write(
		`${import.meta.dir}/banner-${name}.svg`,
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="netbun">\n${[...dots, ...route].join("\n")}\n</svg>\n`,
	);
}
