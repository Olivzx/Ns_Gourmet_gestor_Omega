import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../public/admin.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/admin.js", import.meta.url), "utf8");
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));

test("todos os destinos diretos de innerHTML existem no HTML administrativo", () => {
  const targets = [...js.matchAll(/\$\(["']([^"']+)["']\)\.innerHTML\s*=/g)].map((match) => match[1]);
  const missing = [...new Set(targets.filter((id) => !ids.has(id)))];
  assert.deepEqual(missing, [], "há elementos usados pelo JavaScript que não existem no HTML");
});

test("o painel legado de pagamentos é opcional e a seção financeira continua renderizando", () => {
  assert.match(js, /const dashboardPaymentBreakdown = \$\("payment-breakdown"\);\s*if \(dashboardPaymentBreakdown\)/);
  assert.match(js, /const financePaymentBreakdown = \$\("finance-payment"\);\s*if \(financePaymentBreakdown\)/);
  assert.match(js, /function render\(\)[\s\S]*?renderPayments\(\);[\s\S]*?renderProducts\(\);/);
});

test("a sincronização diferencia falha de API de falha de renderização", () => {
  assert.match(js, /Falhas de renderização não são falhas de conexão\/API/);
  assert.match(js, /Erro ao exibir painel/);
});
