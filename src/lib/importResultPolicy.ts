export function hasImportResultErrors(failed: number, reportedErrors: readonly unknown[]): boolean {
  return failed > 0 || reportedErrors.length > 0;
}
