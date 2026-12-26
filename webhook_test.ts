import { assertEquals } from "@std/assert";
import { classify, type Env, handleRequest } from "./webhook.ts";

Deno.test("classify: issue opened", () => {
  const c = classify("issues", {
    action: "opened",
    issue: { node_id: "I_1", labels: [{ name: "bug" }] },
  });
  assertEquals(c, {
    contentId: "I_1",
    kind: "Issue",
    labels: ["bug"],
    action: "opened",
  });
});

Deno.test("classify: issue reopened (#53)", () => {
  const c = classify("issues", {
    action: "reopened",
    issue: { node_id: "I_2", labels: [] },
  });
  assertEquals(c?.action, "reopened");
  assertEquals(c?.kind, "Issue");
});

Deno.test("classify: issue closed (#53)", () => {
  const c = classify("issues", {
    action: "closed",
    issue: { node_id: "I_3", labels: [] },
  });
  assertEquals(c?.action, "closed");
});

Deno.test("classify: pull_request opened/reopened/closed", () => {
  for (const action of ["opened", "reopened", "closed"] as const) {
    const c = classify("pull_request", {
      action,
      pull_request: { node_id: "PR_1" },
    });
    assertEquals(c, {
      contentId: "PR_1",
      kind: "PullRequest",
      labels: [],
      action,
    });
  }
});

Deno.test("classify: ignores actions other than opened/reopened/closed", () => {
  for (const action of ["labeled", "edited", "synchronize", "assigned"]) {
    assertEquals(
      classify("issues", { action, issue: { node_id: "I_4" } }),
      null,
    );
    assertEquals(
      classify("pull_request", { action, pull_request: { node_id: "PR_2" } }),
      null,
    );
  }
});

Deno.test("classify: ignores unrelated event types", () => {
  assertEquals(
    classify("push", { action: "opened" }),
    null,
  );
  assertEquals(classify(null, { action: "opened" }), null);
});

Deno.test("classify: missing node_id returns null", () => {
  assertEquals(classify("issues", { action: "opened", issue: {} }), null);
  assertEquals(
    classify("pull_request", { action: "opened", pull_request: {} }),
    null,
  );
});

/** Deliver one signed event with fetch replaced; returns the option ids written. */
async function deliver(
  action: string,
  currentKind: string | null,
): Promise<string[]> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const env: Env = {
    GITHUB_WEBHOOK_SECRET: "test",
    FRONT_DESK_APP_ID: "1",
    FRONT_DESK_APP_PRIVATE_KEY: btoa(String.fromCharCode(...der)),
  };
  const body = JSON.stringify({
    action,
    installation: { id: 1 },
    repository: { full_name: "bounded-systems/x", private: false },
    issue: { node_id: "I_1", labels: [] },
  });
  const mac = await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.GITHUB_WEBHOOK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ),
    new TextEncoder().encode(body),
  );
  const hex = [...new Uint8Array(mac)].map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

  const written: string[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/graphql")) {
      return Promise.resolve(Response.json({ token: "t" }));
    }
    const { query, variables } = JSON.parse(String(init?.body));
    let data: unknown = {};
    if (query.includes("projectV2(number")) {
      data = {
        organization: {
          projectV2: {
            id: "P",
            kindField: {
              id: "K",
              options: [{ id: "kind-task", name: "task" }],
            },
            statusField: {
              id: "S",
              options: [{ id: "status-todo", name: "Todo" }],
            },
          },
        },
      };
    } else if (query.includes("addProjectV2ItemById")) {
      const kind = currentKind === null ? null : { name: currentKind };
      data = { addProjectV2ItemById: { item: { id: "IT", kind } } };
    } else {
      written.push(variables.oid);
    }
    return Promise.resolve(Response.json({ data }));
  }) as typeof fetch;
  try {
    const res = await handleRequest(
      new Request("https://x.test/api/github/webhooks", {
        method: "POST",
        headers: {
          "x-hub-signature-256": `sha256=${hex}`,
          "x-github-event": "issues",
        },
        body,
      }),
      env,
    );
    assertEquals(res.status, 200);
  } finally {
    globalThis.fetch = saved;
  }
  return written;
}

Deno.test("handleRequest: a reopened item keeps the Kind it has", async () => {
  assertEquals(await deliver("reopened", "epic"), ["status-todo"]);
});

Deno.test("handleRequest: an item with no Kind gets the default", async () => {
  assertEquals(await deliver("opened", null), ["kind-task"]);
  assertEquals(await deliver("reopened", null), ["kind-task", "status-todo"]);
});
