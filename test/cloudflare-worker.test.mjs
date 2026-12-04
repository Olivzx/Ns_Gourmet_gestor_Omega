import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.mjs";

const env = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "test-secret",
  SUPABASE_PUBLISHABLE_KEY: "test-publishable",
  PUBLIC_ORDER_LIMITER: { async limit() { return { success: true }; } },
};

function request(path, options = {}) {
  return new Request("https://nsgourmet.test" + path, options);
}

test("menu endpoint accepts GET and calls the existing Supabase RPC", async () => {
  const originalFetch = globalThis.fetch;
  let call;
  globalThis.fetch = async (url, options) => {
    call = { url, options };
    return Response.json({
      storeName: "NS Gourmet",
      products: [],
      deliveryRates: [],
      businessHours: { enabled: true, isOpen: true },
    });
  };

  try {
    const response = await worker.fetch(request("/api/public-order/menu"), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.storeName, "NS Gourmet");
    assert.equal(body.demo, false);
    assert.equal(call.url, "https://example.supabase.co/rest/v1/rpc/public_order_menu");
    assert.equal(call.options.headers.apikey, "test-secret");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("menu endpoint rejects methods other than GET", async () => {
  const response = await worker.fetch(request("/api/public-order/menu", { method: "POST" }), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
});

test("order endpoint rejects cross-origin requests before contacting Supabase", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Supabase should not be called"); };

  try {
    const response = await worker.fetch(request("/api/public-order/orders", {
      method: "POST",
      headers: { origin: "https://attacker.example", "content-type": "application/json" },
      body: JSON.stringify({}),
    }), env);
    assert.equal(response.status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("order endpoint rejects malformed JSON", async () => {
  const response = await worker.fetch(request("/api/public-order/orders", {
    method: "POST",
    headers: { origin: "https://nsgourmet.test", "content-type": "application/json" },
    body: "{",
  }), env);
  assert.equal(response.status, 400);
});

test("order endpoint rejects unsupported content types", async () => {
  const response = await worker.fetch(request("/api/public-order/orders", {
    method: "POST",
    headers: { origin: "https://nsgourmet.test", "content-type": "text/plain" },
    body: "{}",
  }), env);
  assert.equal(response.status, 415);
});

test("order endpoint persists first, then returns a configurable WhatsApp handoff URL", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1) return Response.json({ orderId: "order-123", totalCents: 5900, duplicate: false });
    return Response.json({
      storeName: "NS Gourmet",
      whatsapp: "79999999999",
      whatsappEnabled: true,
      whatsappContactName: "NS Gourmet",
      whatsappMessageTemplate: "Pedido {{pedido}} de {{cliente}}: {{total}} - {{produtos}}",
      products: [{ id: "item-1", name: "Bolo de morango", unitPriceCents: 5900 }],
    });
  };

  const payload = {
    requestId: "c1a0c0b2-64f7-4f47-8fd8-83f4e7e3c900",
    customerName: "Cliente de teste",
    fulfillmentType: "pickup",
    paymentMethod: "pix",
    items: [{ productId: "item-1", quantity: 1 }],
  };

  try {
    const response = await worker.fetch(request("/api/public-order/orders", {
      method: "POST",
      headers: { origin: "https://nsgourmet.test", "content-type": "application/json" },
      body: JSON.stringify(payload),
    }), env);
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.orderId, "order-123");
    assert.equal(body.totalCents, 5900);
    assert.equal(body.demo, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://example.supabase.co/rest/v1/rpc/create_public_order");
    assert.deepEqual(JSON.parse(calls[0].options.body), { p_order: payload });
    assert.equal(calls[1].url, "https://example.supabase.co/rest/v1/rpc/public_order_menu");
    assert.match(body.whatsappUrl, /^https:\/\/wa\.me\/5579999999999\?/);
    assert.match(decodeURIComponent(body.whatsappUrl), /Cliente de teste/);
    assert.match(decodeURIComponent(body.whatsappUrl), /Bolo de morango/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("order endpoint returns a controlled error when Supabase secrets are missing", async () => {
  const response = await worker.fetch(request("/api/public-order/orders", {
    method: "POST",
    headers: { origin: "https://nsgourmet.test", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "test" }),
  }), {
    PUBLIC_ORDER_LIMITER: { async limit() { return { success: true }; } },
  });
  assert.equal(response.status, 503);
  assert.match((await response.clone().json()).error, /banco ainda não foi configurada/i);
});


// Regression: Worker output must stay byte-for-byte aligned with public/admin.js.
test("Worker serves the exact current public admin bundle instead of a stale embedded copy", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ email: "ns_gourmet@profissional.com" });
  try {
    const response = await worker.fetch(request("/admin.js", {
      headers: { cookie: "nsg_admin_access=test-access" },
    }), env);
    const served = await response.text();
    const publicBundle = readFileSync(new URL("../public/admin.js", import.meta.url), "utf8");
    assert.equal(response.status, 200);
    assert.equal(served.trim(), publicBundle.trim());
    assert.match(served, /dashboardPaymentBreakdown =/);
    assert.match(served, /if \(dashboardPaymentBreakdown\)/);
    assert.match(served, /Erro ao exibir painel/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin JavaScript is hidden until a valid admin session exists", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ email: "ns_gourmet@profissional.com" });
  try {
    const blocked = await worker.fetch(request("/admin.js"), env);
    assert.equal(blocked.status, 404);
    const response = await worker.fetch(request("/admin.js", { headers: { cookie: "nsg_admin_access=test-access" } }), env);
    const script = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /javascript/i);
    assert.match(script, /print-settings-card/);
    assert.match(script, /save-whatsapp-config/);
    assert.match(script, /hero-slides-input/);
  } finally { globalThis.fetch = originalFetch; }
});

test("public menu endpoint preserves carousel and WhatsApp configuration returned by the RPC", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    storeName: "NS Gourmet", whatsapp: "5579999999999",
    whatsappEnabled: true, whatsappContactName: "NS Gourmet",
    whatsappMessageTemplate: "Pedido {{pedido}}",
    heroSlides: [{ url: "https://cdn.example/slide-1.webp", alt: "Destaque" }],
    heroSlidesEnabled: true, heroSlideIntervalSeconds: 3,
    products: [], deliveryRates: [], businessHours: { isOpen: true },
  });
  try {
    const response = await worker.fetch(request("/api/public-order/menu"), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.whatsappEnabled, true);
    assert.equal(body.whatsappMessageTemplate, "Pedido {{pedido}}");
    assert.equal(body.heroSlides.length, 1);
    assert.equal(body.heroSlideIntervalSeconds, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test("unknown API routes return JSON 404", async () => {
  const response = await worker.fetch(request("/api/not-real"), env);
  assert.equal(response.status, 404);
});

test("order endpoint blocks requests when the per-IP rate limit is exceeded", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Supabase should not be called"); };
  const limitedEnv = {
    ...env,
    PUBLIC_ORDER_LIMITER: { async limit() { return { success: false }; } },
  };

  try {
    const response = await worker.fetch(request("/api/public-order/orders", {
      method: "POST",
      headers: {
        origin: "https://nsgourmet.test",
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.10",
      },
      body: JSON.stringify({ requestId: "test" }),
    }), limitedEnv);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("admin API is protected when no authenticated Supabase session exists", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("No session token should be checked"); };
  try {
    const response = await worker.fetch(request("/api/admin/overview"), env);
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, /autenticação necessária/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin login delegates password verification to Supabase Auth", async () => {
  const originalFetch = globalThis.fetch;
  let call;
  globalThis.fetch = async (url, options) => {
    call = { url: String(url), options };
    return Response.json({
      access_token: "access-test",
      refresh_token: "refresh-test",
      expires_in: 3600,
      user: { email: "ns_gourmet@profissional.com" },
    });
  };
  try {
    const response = await worker.fetch(request("/api/admin/login", {
      method: "POST",
      headers: { origin: "https://nsgourmet.test", "content-type": "application/json" },
      body: JSON.stringify({ username: "ns_gourmet@profissional.com", password: "not-a-real-password" }),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(call.url, "https://example.supabase.co/auth/v1/token?grant_type=password");
    assert.equal(call.options.headers.apikey, "test-publishable");
    assert.equal(JSON.parse(call.options.body).email, "ns_gourmet@profissional.com");
    assert.match(response.headers.get("set-cookie"), /nsg_admin_access=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin login cookie authenticates the following session request", async () => {
  const originalFetch = globalThis.fetch;
  let authCall = 0;
  globalThis.fetch = async (url, options) => {
    authCall += 1;
    if (String(url).endsWith("/auth/v1/token?grant_type=password")) {
      return Response.json({
        access_token: "access-test",
        refresh_token: "refresh-test",
        expires_in: 3600,
        user: { email: "ns_gourmet@profissional.com" },
      });
    }
    if (String(url).endsWith("/auth/v1/user")) {
      assert.match(options.headers.authorization, /Bearer access-test/);
      assert.equal(options.headers.apikey, "test-publishable");
      return Response.json({ email: "ns_gourmet@profissional.com" });
    }
    throw new Error("Unexpected URL: " + url);
  };

  try {
    const login = await worker.fetch(request("/api/admin/login", {
      method: "POST",
      headers: { origin: "https://nsgourmet.test", "content-type": "application/json" },
      body: JSON.stringify({ username: "ns_gourmet@profissional.com", password: "not-a-real-password" }),
    }), env);
    assert.equal(login.status, 200);
    const cookies = login.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    const cookieHeader = cookies.map(value => value.split(";")[0]).join("; ");

    const session = await worker.fetch(request("/api/admin/session", {
      headers: { cookie: cookieHeader },
    }), env);
    assert.deepEqual(await session.json(), { authenticated: true });
    assert.equal(authCall, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin login refuses accounts outside the configured allowlist", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Supabase must not be called for a non-admin email"); };
  try {
    const response = await worker.fetch(request("/api/admin/login", {
      method: "POST",
      headers: { origin: "https://nsgourmet.test", "content-type": "application/json" },
      body: JSON.stringify({ username: "someone@example.com", password: "test" }),
    }), env);
    assert.equal(response.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin login HTML is served directly with its dedicated script", async () => {
  const response = await worker.fetch(request("/gestao-ns-gourmet"), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(await response.text(), /src="\/admin-login\.js" defer/);
});

test("admin login JavaScript is served directly by the Worker", async () => {
  const response = await worker.fetch(request("/admin-login.js"), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /javascript/);
  const script = await response.text();
  assert.match(script, /\/api\/admin\/login/);
  assert.match(script, /\/api\/admin\/session/);
});

test("admin route serves login page until the Supabase session is verified", async () => {
  const response = await worker.fetch(request("/gestao-ns-gourmet"), {
    ...env,
    ASSETS: {
      async fetch(assetRequest) {
        return new Response(new URL(assetRequest.url).pathname, { headers: { "content-type": "text/plain" } });
      },
    },
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /src="\/admin-login\.js" defer/);
});

test("legacy admin URL redirects to the canonical management route", async () => {
  const response = await worker.fetch(request("/admin.html"), {
    ...env,
    ASSETS: {
      async fetch(assetRequest) {
        return new Response(new URL(assetRequest.url).pathname);
      },
    },
  });
  assert.equal(response.status, 308);
  assert.match(response.headers.get("location"), /\/gestao-ns-gourmet$/);
});


test("admin store config persists business hours and returns the saved row", async () => {
  const originalFetch = globalThis.fetch;
  let patchBody;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).endsWith("/auth/v1/user")) return Response.json({ email: "ns_gourmet@profissional.com" });
    if (String(url).includes("/rest/v1/public_store_settings") && options.method === "PATCH") {
      patchBody = JSON.parse(options.body);
      return Response.json([{
        business_hours: patchBody.business_hours,
        business_hours_enabled: patchBody.business_hours_enabled,
        accepting_orders: true,
        time_zone: "America/Maceio",
        origin_address: "",
        delivery_fallback_cents: 200,
        delivery_fallback_km: 3,
      }]);
    }
    if (String(url).includes("/rest/v1/public_store_settings")) {
      return Response.json([{
        business_hours: {},
        business_hours_enabled: false,
        accepting_orders: false,
        time_zone: "America/Maceio",
      }]);
    }
    throw new Error("Unexpected Supabase request: " + url);
  };
  const businessHours = Object.fromEntries(["mon","tue","wed","thu","fri","sat","sun"].map(day => [day, {
    closed: day === "sun", open: "12:30", close: "19:00",
  }]));
  try {
    const response = await worker.fetch(request("/api/admin/store-config", {
      method: "POST",
      headers: {
        origin: "https://nsgourmet.test",
        cookie: "nsg_admin_access=test-access",
        "content-type": "application/json",
      },
      body: JSON.stringify({ businessHours, acceptingOrders: true }),
    }), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(patchBody.business_hours, businessHours);
    assert.equal(patchBody.business_hours_enabled, true);
    assert.equal(patchBody.accepting_orders, true);
    assert.deepEqual(body.config.businessHours, businessHours);
    assert.equal(body.config.acceptingOrders, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin store config rejects invalid or incomplete business hours", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/v1/user")) return Response.json({ email: "ns_gourmet@profissional.com" });
    if (String(url).includes("/rest/v1/public_store_settings")) return Response.json([{
      business_hours: {}, business_hours_enabled: false, accepting_orders: false,
    }]);
    throw new Error("The invalid schedule must not be written");
  };
  try {
    const response = await worker.fetch(request("/api/admin/store-config", {
      method: "POST",
      headers: {
        origin: "https://nsgourmet.test",
        cookie: "nsg_admin_access=test-access",
        "content-type": "application/json",
      },
      body: JSON.stringify({ businessHours: { mon: { closed: false, open: "19:00", close: "12:30" } } }),
    }), env);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /horários/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("admin and public order JavaScript are served with the correct access rules", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ email: "ns_gourmet@profissional.com" });
  try {
    const adminResponse = await worker.fetch(request("/admin.js", { headers: { cookie: "nsg_admin_access=test-access" } }), env);
    const publicResponse = await worker.fetch(request("/pedido.js"), env);
    const adminScript = await adminResponse.text();
    const publicScript = await publicResponse.text();
    assert.equal(adminResponse.status, 200);
    assert.equal(publicResponse.status, 200);
    assert.match(adminResponse.headers.get("content-type"), /javascript/i);
    assert.match(publicResponse.headers.get("content-type"), /javascript/i);
    assert.match(adminScript, /store-mode-controls|Abrir loja agora/);
    assert.match(adminScript, /product-stock|stockQuantity/);
    assert.match(adminScript, /print-settings-card/);
    assert.match(publicScript, /stockQuantity|menu-stock/);
    assert.match(publicScript, /Horario automático desativado|Horário automático desativado/);
  } finally { globalThis.fetch = originalFetch; }
});


test("admin store config persists manual open override and automatic reset", async () => {
  const originalFetch = globalThis.fetch;
  let patchBody;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).endsWith("/auth/v1/user")) return Response.json({ email: "ns_gourmet@profissional.com" });
    if (String(url).includes("/rest/v1/public_store_settings") && options.method === "PATCH") {
      patchBody = JSON.parse(options.body);
      return Response.json([{ business_hours: {}, business_hours_enabled: true, accepting_orders: true,
        manual_open_override: patchBody.manual_open_override, time_zone: "America/Maceio", origin_address: "",
        delivery_fallback_cents: 200, delivery_fallback_km: 3 }]);
    }
    if (String(url).includes("/rest/v1/public_store_settings")) return Response.json([{ business_hours: {},
      business_hours_enabled: true, accepting_orders: true, manual_open_override: null, time_zone: "America/Maceio" }]);
    throw new Error("Unexpected Supabase request: " + url);
  };
  try {
    for (const value of [true, false, null]) {
      const response = await worker.fetch(request("/api/admin/store-config", {
        method: "POST", headers: { origin: "https://nsgourmet.test", cookie: "nsg_admin_access=test-access", "content-type": "application/json" },
        body: JSON.stringify({ manualOpenOverride: value }),
      }), env);
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(patchBody.manual_open_override, value);
      assert.equal(body.config.manualOpenOverride, value);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("admin store config rejects invalid manual open override", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/auth/v1/user")) return Response.json({ email: "ns_gourmet@profissional.com" });
    if (String(url).includes("/rest/v1/public_store_settings")) return Response.json([{ manual_open_override: null }]);
    throw new Error("Invalid manual mode must not be written");
  };
  try {
    const response = await worker.fetch(request("/api/admin/store-config", {
      method: "POST", headers: { origin: "https://nsgourmet.test", cookie: "nsg_admin_access=test-access", "content-type": "application/json" },
      body: JSON.stringify({ manualOpenOverride: "open" }),
    }), env);
    assert.equal(response.status, 400);
  } finally { globalThis.fetch = originalFetch; }
});


test("stock API validates integer quantities and normalizes product stock", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.endsWith("/auth/v1/user")) return Response.json({ email: "ns_gourmet@profissional.com" });
    calls.push({ target, options });
    if (target.includes("/rest/v1/public_order_products") && options.method === "PATCH") {
      return Response.json([{ id: "bolo-teste", name: "Bolo teste", category: "Bolos", unit_price_cents: 3000, available: false, stock_quantity: 0, image_url: null }]);
    }
    throw new Error("Unexpected Supabase request: " + target);
  };
  try {
    const response = await worker.fetch(request("/api/admin/products/bolo-teste", {
      method: "PATCH",
      headers: { origin: "https://nsgourmet.test", cookie: "nsg_admin_access=test-access", "content-type": "application/json" },
      body: JSON.stringify({ stockQuantity: 0 }),
    }), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.product.stockQuantity, 0);
    assert.equal(body.product.available, false);
    assert.equal(JSON.parse(calls[0].options.body).stock_quantity, 0);
    const invalid = await worker.fetch(request("/api/admin/products/bolo-teste", {
      method: "PATCH",
      headers: { origin: "https://nsgourmet.test", cookie: "nsg_admin_access=test-access", "content-type": "application/json" },
      body: JSON.stringify({ stockQuantity: -2 }),
    }), env);
    assert.equal(invalid.status, 400);
  } finally { globalThis.fetch = originalFetch; }
});
