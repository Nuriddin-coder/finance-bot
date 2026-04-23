export type IntentType =
  | 'income'
  | 'expense'
  | 'report'
  | 'query'
  | 'edit'
  | 'delete';

export interface ParsedIntent {
  type: IntentType;
  amount: number | null;
  category: string | null;
  /** Relative labels like "today" or period hints like "week" for reports, or ISO date strings */
  date: string | null;
  note: string | null;
}
