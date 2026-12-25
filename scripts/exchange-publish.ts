import { getDb } from "@/lib/db/pg/client";
import { exchangeConfig } from "@/lib/exchange/config";
import { LocalFolderTransport } from "@/lib/exchange/localFolder";
import { publishScan } from "@/lib/exchange/publish";
import { loadEnv } from "./env";

/** npm run exchange:publish -- <scanId>   Writes one finished scan to the exchange folder. No provider is called. */
async function main() {
  loadEnv();
  const scanId = process.argv[2] ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(scanId)) throw new Error("Usage: npm run exchange:publish -- <scanId>");
  const cfg = exchangeConfig();
  if (!cfg.enabled) throw new Error(`Exchange is off: ${cfg.reason === "off" ? "set SCOUT_EXCHANGE_ENABLED=true" : cfg.reason}`);
  const res = await publishScan(getDb(), new LocalFolderTransport(cfg.dir), { scanId });
  console.log(`Published ${res.archive}${res.latest ? " (also latest)" : " (latest holds a newer scan)"}: ${res.files.join(", ")}`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
