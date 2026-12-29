import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { CATALOG } from "./catalog.ts";

const WEB_PUBLIC = fileURLToPath(new URL("../../../web/public", import.meta.url));

test("every built-in has a logo, and every image logo is a file the web app ships", () => {
  for (const c of CATALOG) {
    expect(c.icon, `${c.id} has no icon`).toBeDefined();
    if (c.icon && "image" in c.icon)
      expect(existsSync(`${WEB_PUBLIC}${c.icon.image}`), `${c.id}: ${c.icon.image}`).toBe(true);
  }
});

const ownClientOf = (id: string) => {
  const auth = CATALOG.find((c) => c.id === id)?.auth;
  return auth && "ownClient" in auth && auth.ownClient ? auth.ownClient : undefined;
};

const GOOGLE = ["gmail", "google-calendar", "google-drive", "google-docs", "google-sheets"];

test("every Google service opens Google's Personal mode page and shares one client and one step list", () => {
  const gmail = ownClientOf("gmail");
  expect(gmail?.steps.length).toBeGreaterThan(0);
  for (const id of GOOGLE) {
    const client = ownClientOf(id);
    expect(client?.setupUrl, id).toBe(
      "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
    );
    expect(client?.steps, id).toEqual(gmail?.steps);
    expect(client?.appLabel, id).toBe(gmail?.appLabel);
  }
  const steps = gmail?.steps.join("\n");
  for (const need of ["redirect address", "AI-powered agent", "External project", "Internal app"])
    expect(steps).toContain(need);
});

test("no Google step asks for the preview program, Testing status or a weekly sign-in", () => {
  for (const id of GOOGLE)
    expect(ownClientOf(id)?.steps.join("\n"), id).not.toMatch(
      /preview|\btesting\b|test user|week|seven days/i,
    );
});

test("each Google service asks for its own scopes", () => {
  const scopes = GOOGLE.map((id) => [
    id,
    ownClientOf(id)?.scope?.replaceAll("https://www.googleapis.com/auth/", ""),
  ]);
  expect(Object.fromEntries(scopes)).toEqual({
    gmail: "gmail.modify",
    "google-calendar": "calendar.calendarlist.readonly calendar.events.freebusy calendar.events",
    "google-drive": "drive.readonly drive.file",
    "google-docs": "drive.readonly drive.file documents",
    "google-sheets": "drive.readonly drive.file spreadsheets",
  });
});
