// A save that another layer still overrides is not "set": no request completes and the copy says so (fix 1, minor 1).
import { describe, expect, it, vi } from "vitest";
import { RequestStore } from "../../src/ui/requests.js";
import * as copy from "../../src/ui/copy.js";

vi.mock("../../src/core/value-write.js", () => ({
  writeValue: () => ({ status: "saved", durable: true, misreadBy: [], file: ".env", created: false, warnings: [], effective: false }),
}));

describe("value route: saved but not effective", () => {
  it("replies with the distinct copy and does not mark the request set", async () => {
    const { valueRoute } = await import("../../src/ui/routes/value.js");
    const requests = new RequestStore();
    const id = requests.create(["API_KEY"]);
    const reply = await valueRoute.handler({ root: "/nowhere", requests, body: { key: "API_KEY", value: "v" }, params: [] });
    expect(reply).toMatchObject({ status: 200, json: { saved: true, effective: false, message: copy.SAVED_NOT_EFFECTIVE } });
    expect(await requests.await(id, 0)).toEqual({ API_KEY: "not set" });
  });
});
