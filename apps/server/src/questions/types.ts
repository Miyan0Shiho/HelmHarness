export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface QuestionItem {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly allowCustom: boolean;
  readonly options: readonly QuestionOption[];
}

export interface PendingQuestionPrompt {
  readonly questionId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly title?: string;
  readonly questions: readonly QuestionItem[];
  readonly createdAt: number;
}

export interface QuestionAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly customText?: string;
}

export type QuestionResolution =
  | { readonly action: 'answer'; readonly answers: readonly QuestionAnswerItem[] }
  | { readonly action: 'dismiss'; readonly note?: string };

export interface QuestionManagementApi {
  listPending(sessionId: string): PendingQuestionPrompt[];
  resolve(questionId: string, resolution: QuestionResolution): PendingQuestionPrompt;
}

export class QuestionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'QuestionError';
    this.code = code;
    this.status = status;
  }
}
