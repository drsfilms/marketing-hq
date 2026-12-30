import { DEFAULTS } from "../settings";
import type { ClientConfig } from "../types";

export function sampleClient(overrides: Partial<ClientConfig> = {}): ClientConfig {
  return {
    ...structuredClone(DEFAULTS),
    display_name: "Sample", product_one_liner: "sample category",
    google_ads: { customer_id: "1".repeat(10), login_customer_id: "" },
    campaigns: {
      testing_campaign_id: "1", testing_campaign_name: "testing",
      winners_campaign_id: "2", winners_campaign_name: "winners",
      brand_protection_campaign_id: "3", brand_protection_campaign_name: "brand",
    },
    promotion: { ...DEFAULTS.promotion, landing_page_url: "https://example.test/", brand_headline: "Sample",
      descriptions: ["Description one", "Description two"], headline_pool: ["Heading one", "Heading two"] },
    relevance: { product_context: "Sample category", min_confidence: 0.6 },
    ...overrides,
  };
}
