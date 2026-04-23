import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';

/** API uses lowercase enums in JSON */
export type ApiTransactionType = 'income' | 'expense';
type ApiTransactionTypeWire = 'INCOME' | 'EXPENSE';

export interface CategoryDto {
  id: string;
  name: string;
  type: ApiTransactionType;
  icon?: string;
  color?: string;
  isDefault?: boolean;
  companyId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateCategoryPayload {
  name: string;
  type: ApiTransactionType;
  icon?: string;
  color?: string;
}

export type BudgetPeriod = 'weekly' | 'monthly' | 'yearly';

export interface BudgetDto {
  id: string;
  categoryId: string;
  categoryName?: string;
  amount: number;
  period: BudgetPeriod;
  companyId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateBudgetPayload {
  categoryId: string;
  amount: number;
  period: BudgetPeriod;
}

export interface UpdateBudgetPayload {
  categoryId?: string;
  amount?: number;
  period?: BudgetPeriod;
}

export interface TransactionDto {
  id: string;
  amount: number;
  type: ApiTransactionType;
  categoryId: string;
  categoryName: string;
  categoryIcon?: string;
  date: string;
  note?: string | null;
  source?: 'manual' | 'telegram';
  companyId?: string;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AnalyticsOverviewDto {
  current: {
    income: number;
    expense: number;
    net: number;
    count: number;
  };
  previous: {
    income: number;
    expense: number;
    net: number;
    count: number;
  };
  changes: {
    incomeChange: number;
    expenseChange: number;
    netChange: number;
  };
}

export interface CreateTransactionPayload {
  amount: number;
  type: ApiTransactionType;
  categoryId: string;
  date?: string;
  note?: string | null;
  /** When supported by the backend */
  source?: 'manual' | 'telegram';
}

export interface UpdateTransactionPayload {
  amount?: number;
  categoryId?: string;
  date?: string;
  note?: string | null;
  type?: ApiTransactionType;
  source?: 'manual' | 'telegram';
}

type ApiEnvelope<T> = {
  success?: boolean;
  message?: string;
  data?: T;
};

@Injectable()
export class ApiService {
  private readonly logger = new Logger(ApiService.name);
  private readonly http: AxiosInstance;

  constructor(private readonly config: ConfigService) {
    const baseURL = this.normalizeBaseUrl(
      this.config.getOrThrow<string>('BACKEND_API_URL'),
    );
    const token = this.config.getOrThrow<string>('BACKEND_API_TOKEN');

    this.http = axios.create({
      baseURL,
      timeout: 60_000,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
  }

  /**
   * Accepts API root or a Swagger/docs URL and returns the origin + optional API prefix.
   * Set BACKEND_API_URL to the base that already includes your version path, e.g.
   * https://api.example.com/api/v1 — then this client calls /transactions, /categories, etc.
   */
  private normalizeBaseUrl(raw: string): string {
    let url = raw.trim().replace(/\/+$/, '');
    url = url.replace(/\/api\/docs(?:-json)?$/i, '');
    url = url.replace(/\/docs(?:-json)?$/i, '');
    return url;
  }

  private toWireType(type: ApiTransactionType): ApiTransactionTypeWire {
    return type === 'income' ? 'INCOME' : 'EXPENSE';
  }

  private fromWireType(type: string | undefined): ApiTransactionType {
    return String(type).toUpperCase() === 'INCOME' ? 'income' : 'expense';
  }

  private normalizeCategory(raw: CategoryDto | Record<string, unknown>): CategoryDto {
    const obj = raw as Record<string, unknown>;
    return {
      id: String(obj.id ?? ''),
      name: String(obj.name ?? ''),
      type: this.fromWireType(String(obj.type ?? 'EXPENSE')),
      icon: obj.icon ? String(obj.icon) : undefined,
      color: obj.color ? String(obj.color) : undefined,
      isDefault:
        typeof obj.isDefault === 'boolean' ? obj.isDefault : undefined,
      companyId: obj.companyId ? String(obj.companyId) : undefined,
      createdAt: obj.createdAt ? String(obj.createdAt) : undefined,
      updatedAt: obj.updatedAt ? String(obj.updatedAt) : undefined,
    };
  }

  private normalizeTransaction(
    raw: TransactionDto | Record<string, unknown>,
  ): TransactionDto {
    const obj = raw as Record<string, unknown>;
    return {
      id: String(obj.id ?? ''),
      amount: Number(obj.amount ?? 0),
      type: this.fromWireType(String(obj.type ?? 'EXPENSE')),
      categoryId: String(obj.categoryId ?? ''),
      categoryName: String(obj.categoryName ?? ''),
      categoryIcon: obj.categoryIcon ? String(obj.categoryIcon) : undefined,
      date: String(obj.date ?? new Date().toISOString()),
      note:
        obj.note === null || obj.note === undefined ? null : String(obj.note),
      source:
        obj.source === 'manual' || obj.source === 'telegram'
          ? obj.source
          : undefined,
      companyId: obj.companyId ? String(obj.companyId) : undefined,
      createdBy: obj.createdBy ? String(obj.createdBy) : undefined,
      createdAt: obj.createdAt ? String(obj.createdAt) : undefined,
      updatedAt: obj.updatedAt ? String(obj.updatedAt) : undefined,
    };
  }

  private normalizeBudget(raw: BudgetDto | Record<string, unknown>): BudgetDto {
    const obj = raw as Record<string, unknown>;
    const periodRaw = String(obj.period ?? 'monthly').toLowerCase();
    const period: BudgetPeriod =
      periodRaw === 'weekly' || periodRaw === 'yearly' ? periodRaw : 'monthly';
    return {
      id: String(obj.id ?? ''),
      categoryId: String(obj.categoryId ?? ''),
      categoryName: obj.categoryName ? String(obj.categoryName) : undefined,
      amount: Number(obj.amount ?? 0),
      period,
      companyId: obj.companyId ? String(obj.companyId) : undefined,
      createdAt: obj.createdAt ? String(obj.createdAt) : undefined,
      updatedAt: obj.updatedAt ? String(obj.updatedAt) : undefined,
    };
  }

  async listCategories(type: ApiTransactionType): Promise<CategoryDto[]> {
    const { data } = await this.http.get<ApiEnvelope<CategoryDto[]> | CategoryDto[]>(
      '/categories',
      {
      params: { type: this.toWireType(type) },
      },
    );
    const rows = this.unwrapData(data, []);
    return rows.map((r) => this.normalizeCategory(r));
  }

  async createCategory(payload: CreateCategoryPayload): Promise<CategoryDto> {
    const { data } = await this.http.post<ApiEnvelope<CategoryDto> | CategoryDto>(
      '/categories',
      {
        name: payload.name,
        type: this.toWireType(payload.type),
        icon: payload.icon ?? '📌',
        color: payload.color ?? '#22c55e',
      },
    );
    return this.normalizeCategory(this.unwrapData(data));
  }

  async listTransactions(
    params?: Record<string, unknown>,
  ): Promise<TransactionDto[]> {
    const { data } = await this.http.get<
      ApiEnvelope<TransactionDto[]> | TransactionDto[]
    >('/transactions', {
      params,
    });
    const rows = this.unwrapData(data, []);
    return rows.map((r) => this.normalizeTransaction(r));
  }

  async createTransaction(
    payload: CreateTransactionPayload,
  ): Promise<TransactionDto> {
    const { data } = await this.http.post<ApiEnvelope<TransactionDto> | TransactionDto>(
      '/transactions',
      {
        ...payload,
        type: this.toWireType(payload.type),
      },
    );
    return this.normalizeTransaction(this.unwrapData(data));
  }

  async updateTransaction(
    id: string,
    payload: UpdateTransactionPayload,
  ): Promise<TransactionDto> {
    const requestPayload =
      payload.type !== undefined
        ? {
            ...payload,
            type: this.toWireType(payload.type),
          }
        : payload;
    const { data } = await this.http.put<ApiEnvelope<TransactionDto> | TransactionDto>(
      `/transactions/${id}`,
      requestPayload,
    );
    return this.normalizeTransaction(this.unwrapData(data));
  }

  async deleteTransaction(id: string): Promise<void> {
    await this.http.delete(`/transactions/${id}`);
  }

  /** Report-style totals for the assistant (replaces legacy transactions/summary). */
  async getAnalyticsOverview(params: {
    period?: 'today' | 'week' | 'month' | 'year';
  }): Promise<AnalyticsOverviewDto> {
    const { data } = await this.http.get<
      ApiEnvelope<AnalyticsOverviewDto> | AnalyticsOverviewDto
    >(
      '/analytics/overview',
      { params },
    );
    return this.unwrapData(data);
  }

  async getCompany(): Promise<Record<string, unknown>> {
    const { data } = await this.http.get<
      ApiEnvelope<Record<string, unknown>> | Record<string, unknown>
    >('/companies');
    return this.unwrapData(data);
  }

  async listBudgets(): Promise<BudgetDto[]> {
    const { data } = await this.http.get<ApiEnvelope<BudgetDto[]> | BudgetDto[]>(
      '/budgets',
    );
    const rows = this.unwrapData(data, []);
    return rows.map((r) => this.normalizeBudget(r));
  }

  async createBudget(payload: CreateBudgetPayload): Promise<BudgetDto> {
    const { data } = await this.http.post<ApiEnvelope<BudgetDto> | BudgetDto>(
      '/budgets',
      payload,
    );
    return this.normalizeBudget(this.unwrapData(data));
  }

  async updateBudget(id: string, payload: UpdateBudgetPayload): Promise<BudgetDto> {
    const { data } = await this.http.put<ApiEnvelope<BudgetDto> | BudgetDto>(
      `/budgets/${id}`,
      payload,
    );
    return this.normalizeBudget(this.unwrapData(data));
  }

  async deleteBudget(id: string): Promise<void> {
    await this.http.delete(`/budgets/${id}`);
  }

  private unwrapData<T>(payload: ApiEnvelope<T> | T, fallback?: T): T {
    if (
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      'data' in (payload as Record<string, unknown>)
    ) {
      const wrapped = payload as ApiEnvelope<T>;
      if (wrapped.data !== undefined) {
        return wrapped.data;
      }
    }

    if (fallback !== undefined) {
      return fallback;
    }
    return payload as T;
  }

  logAxiosError(error: unknown): void {
    if (axios.isAxiosError(error)) {
      this.logger.error(
        `API ${error.config?.method} ${error.config?.url} -> ${error.response?.status}`,
        error.response?.data,
      );
    } else {
      this.logger.error(error);
    }
  }
}
