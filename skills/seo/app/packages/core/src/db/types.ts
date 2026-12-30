import type { SeoArticleAuditsTable, SeoArticlesTable, SeoKeywordsTable, SeoPlaybooksTable, SeoRunsTable, SeoSettingsTable } from "../seo/tables";

export interface Database {
  seo_settings: SeoSettingsTable;
  seo_keywords: SeoKeywordsTable;
  seo_articles: SeoArticlesTable;
  seo_playbooks: SeoPlaybooksTable;
  seo_article_audits: SeoArticleAuditsTable;
  seo_runs: SeoRunsTable;
}
