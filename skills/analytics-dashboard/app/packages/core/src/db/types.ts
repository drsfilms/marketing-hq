import type { ColumnType, Generated } from "kysely";
import type { CsvColumn, SourceKind } from "../types";

type Json<T> = ColumnType<T, string, string>;
type Stamp = ColumnType<Date, Date | undefined, Date>;

export interface Database {
  analytics_boards: {
    id: Generated<number>;
    name: string;
    source: SourceKind;
    table_id: string;
    measure: string;
    date_field: string | null;
    group_field: string | null;
    created_at: Stamp;
  };
  analytics_datasets: { id: Generated<number>; name: string; columns: Json<CsvColumn[]>; row_count: number; updated_at: Stamp };
  analytics_rows: { dataset_id: number; n: number; data: Json<Record<string, string | number | null>> };
  analytics_cache: { key: string; value: Json<unknown>; created_at: Stamp };
}
