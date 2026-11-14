import { expect, it } from "vitest";
import { delimiterFor, numericColumns, parseCsv } from "../../public/app/lib/csv.ts";

it("reads rows and fields, with quoted fields holding commas, line breaks and doubled quotes", () => {
	const text = 'name,note,amount\nTea,"Uji, matcha",500\nDinner,"for two\nat Gion",6800\nTamagoyaki,"the ""good"" one",350\n';
	expect(parseCsv(text)).toEqual({
		rows: [
			["name", "note", "amount"],
			["Tea", "Uji, matcha", "500"],
			["Dinner", "for two\nat Gion", "6800"],
			["Tamagoyaki", 'the "good" one', "350"],
		],
		cut: false,
	});
});

it("takes CRLF and lone CR line breaks, a byte-order mark, and a last line with no break", () => {
	expect(parseCsv("﻿a,b\r\n1,2\r3,4").rows).toEqual([
		["a", "b"],
		["1", "2"],
		["3", "4"],
	]);
	// A CRLF inside quotes is kept as written.
	expect(parseCsv('a\r\n"x\r\ny"\r\n').rows).toEqual([["a"], ["x\r\ny"]]);
});

it("keeps empty fields, ragged rows and a quoted empty line; skips blank lines", () => {
	expect(parseCsv('a,b,c\n1,,\n\n2\n""\n,\n').rows).toEqual([["a", "b", "c"], ["1", "", ""], ["2"], [""], ["", ""]]);
	expect(parseCsv("").rows).toEqual([]);
	expect(parseCsv("\n\n").rows).toEqual([]);
});

it("is lenient where a file is broken: an open quote runs to the end, a stray quote stays", () => {
	expect(parseCsv('a,"open\nstill open').rows).toEqual([["a", "open\nstill open"]]);
	expect(parseCsv('5" screen,ok\n').rows).toEqual([['5" screen', "ok"]]);
});

it("reads TSV with a tab, chosen by the file's name", () => {
	expect(delimiterFor("data.tsv")).toBe("\t");
	expect(delimiterFor("DATA.TAB")).toBe("\t");
	expect(delimiterFor("budget.csv")).toBe(",");
	expect(parseCsv('a\tb,c\n"1\t2"\t3', { delimiter: "\t" }).rows).toEqual([
		["a", "b,c"],
		["1\t2", "3"],
	]);
});

it("finds the columns of figures, to set them flush right", () => {
	const body = [
		["2026-11-02", "Tea", "420", "1,250.50", "12%", ""],
		["2026-11-03", "Dinner", "-6800", "$3", "", "x"],
		["2026-11-04", "Bus 12", "", "€ 4.5", "7 %", ""],
	];
	expect(numericColumns(body)).toEqual([false, false, true, true, true, false]);
	expect(numericColumns([])).toEqual([]);
	expect(numericColumns([["1,2,3"]])).toEqual([false]);
});

it("stops at the row cap and says whether rows were left", () => {
	const text = Array.from({ length: 10 }, (_, i) => `row${i},${i}`).join("\n");
	expect(parseCsv(text, { limit: 3 })).toEqual({ rows: [["row0", "0"], ["row1", "1"], ["row2", "2"]], cut: true });
	expect(parseCsv(`${text}\n`, { limit: 10 }).cut).toBe(false);
	expect(parseCsv(text, { limit: 10 }).cut).toBe(false);
	expect(parseCsv("a\nb\n\n\n", { limit: 2 }).cut).toBe(false);
});
