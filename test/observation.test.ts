import { expect, test } from "bun:test";
import { parseObservation } from "../src/observation.ts";

test("redacts password nodes and their descendants without hiding ordinary labels", () => {
	const { nodes } = parseObservation(`<?xml version="1.0" encoding="UTF-16"?>
<hierarchy>
  <node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][100,100]">
    <node class="android.widget.EditText" text="hidden-value" content-desc="hidden-description" password="true" enabled="true" focused="true" bounds="[1,1][50,20]">
      <node class="android.widget.EditText" text="hidden-child" enabled="true" focused="true" bounds="[2,2][40,19]"/>
    </node>
    <node class="android.widget.Button" text="Open &amp; continue" clickable="true" enabled="true" bounds="[1,30][50,60]"/>
  </node>
</hierarchy>`);
	expect(nodes.map(({ text, description, password }) => [text, description, password])).toEqual([
		["", "", true],
		["", "", true],
		["Open & continue", "", false],
	]);
});
