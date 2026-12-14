import { Check, ClipboardList, Pencil } from 'lucide-react';

export interface PlanReviewCardProps {
  disabled?: boolean;
  onApprove: () => void;
  onRevise: () => void;
}

/**
 * Action card shown after a Plan-mode assistant reply so the operator can
 * approve the plan (switching to Build mode and executing) or request changes.
 */
export function PlanReviewCard({ disabled = false, onApprove, onRevise }: PlanReviewCardProps) {
  return (
    <div
      role="region"
      aria-label="Plan review"
      data-testid="plan-review-card"
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2 text-primary">
        <ClipboardList size={15} className="shrink-0 text-accent" aria-hidden="true" />
        <span className="font-medium">Plan ready for review</span>
        <span className="hidden text-secondary sm:inline">Approve to switch to Build mode and implement.</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={onRevise}
          className="btn-secondary min-h-10 gap-1.5 px-3 py-1.5 text-xs max-sm:min-h-11"
        >
          <Pencil size={13} aria-hidden="true" />
          Revise plan
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={onApprove}
          className="btn-primary min-h-10 gap-1.5 px-3 py-1.5 text-xs max-sm:min-h-11"
        >
          <Check size={13} aria-hidden="true" />
          Approve &amp; build
        </button>
      </div>
    </div>
  );
}
