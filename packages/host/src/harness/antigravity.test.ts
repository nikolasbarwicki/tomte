import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { antigravityTool } from "./antigravity.ts";

const antigravityToolIn = (call: Parameters<typeof antigravityTool>[0]) =>
  antigravityTool(call, "/w");

describe("Antigravity's tool calls", () => {
  test("map to the names and inputs the host's approvals decide on", () => {
    const at = (path: string) => [{ path }];
    expect(
      antigravityToolIn({
        toolCallId: "1",
        name: "call_mcp_tool",
        kind: "other",
        rawInput: { ServerName: "gmail", ToolName: "send", Arguments: { to: "a@b.c" } },
      }),
    ).toEqual({ name: "mcp__gmail__send", input: { to: "a@b.c" } });
    expect(
      antigravityToolIn({
        toolCallId: "2",
        name: "run_command",
        kind: "execute",
        title: "ls",
        rawInput: { CommandLine: "ls -la" },
      }),
    ).toEqual({ name: "Bash", input: { command: "ls -la" } });
    expect(
      antigravityToolIn({
        toolCallId: "3",
        name: "write_to_file",
        kind: "edit",
        locations: at("/w/a.txt"),
      }),
    ).toEqual({ name: "Write", input: { file_path: "/w/a.txt" } });
    expect(
      antigravityToolIn({
        toolCallId: "4",
        name: "view_file",
        kind: "read",
        locations: at("/w/b.txt"),
      }),
    ).toEqual({ name: "Read", input: { file_path: "/w/b.txt" } });
    expect(
      antigravityToolIn({ toolCallId: "4", name: "search_web", rawInput: { query: "bun" } }),
    ).toEqual({ name: "WebSearch", input: { query: "bun" } });
    // Judging only the first place would hide the second.
    expect(
      antigravityToolIn({
        toolCallId: "4",
        name: "view_file",
        kind: "read",
        locations: [...at("/w/b.txt"), ...at("/etc/passwd")],
      }).name,
    ).toBe("view_file");
    // A change to several says which, so the rules judge each.
    expect(
      antigravityToolIn({
        toolCallId: "4",
        name: "multi_replace_file_content",
        kind: "edit",
        locations: [...at("/w/a"), ...at("/etc/passwd")],
      }),
    ).toEqual({
      name: "multi_replace_file_content",
      input: {},
      files: ["/w/a", "/etc/passwd"],
    });
    expect(
      antigravityToolIn({ toolCallId: "5", name: "write_to_file", kind: "edit", rawInput: "oops" }),
    ).toEqual({ name: "write_to_file", input: {} });
  });

  test("a command that runs outside the session's folder says where, so it is another card and approval", () => {
    const run = (Cwd: string) =>
      antigravityTool(
        {
          toolCallId: "1",
          name: "run_command",
          kind: "execute",
          rawInput: { CommandLine: "a & b", Cwd },
        },
        "/w",
      ).input.command;
    expect(run("/w")).toBe("a & b");
    expect(run("/w/")).toBe("a & b");
    expect(run("/x y")).toBe(`cd ${JSON.stringify(resolve("/x y"))} || exit\na & b`);
    expect(run("sub")).toBe(`cd ${JSON.stringify(resolve("/w/sub"))} || exit\na & b`);
  });
});
