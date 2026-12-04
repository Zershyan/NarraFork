/**
 * 思考档位映射测试（设计文档 §4 的映射表）。
 */

import { describe, expect, test } from "bun:test";
import { fromAgyThoughtLevel, toAgyThoughtLevel } from "../agy/agy-thought-level";

describe("toAgyThoughtLevel", () => {
	test("按设计文档的映射表转换", () => {
		expect(toAgyThoughtLevel("none")).toBe("low");
		expect(toAgyThoughtLevel("low")).toBe("low");
		expect(toAgyThoughtLevel("medium")).toBe("medium");
		expect(toAgyThoughtLevel("high")).toBe("high");
		expect(toAgyThoughtLevel("xhigh")).toBe("xhigh");
		expect(toAgyThoughtLevel("max")).toBe("xhigh");
	});

	test("未指定档位时用调用给的默认值", () => {
		expect(toAgyThoughtLevel(undefined, "high")).toBe("high");
		expect(toAgyThoughtLevel(undefined)).toBe("medium");
	});
});

describe("fromAgyThoughtLevel", () => {
	test("已知档位原样回转", () => {
		expect(fromAgyThoughtLevel("low")).toBe("low");
		expect(fromAgyThoughtLevel("xhigh")).toBe("xhigh");
	});

	test("未知档位返回 undefined 而不是猜一个", () => {
		expect(fromAgyThoughtLevel("ultra")).toBeUndefined();
		expect(fromAgyThoughtLevel(undefined)).toBeUndefined();
	});
});
