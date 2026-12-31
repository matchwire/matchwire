/**
 * The component the fake fragments point at: it renders the `label` it was
 * handed and, when it was handed `data`, that count. One file serves the
 * point that loads and the one that does not, and it speaks no catalog key.
 */
export default function TestEeFragment({
  label,
  data,
}: {
  readonly label?: string;
  readonly data?: { readonly count: number };
}) {
  return (
    <p data-testid="test-ee-fragment" data-count={data?.count}>
      {label}
    </p>
  );
}
