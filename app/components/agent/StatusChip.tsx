import type { Chip } from "./format";
import styles from "./agent.module.css";

/** A small status label. The words carry the meaning; the colour is only a hint. */
export default function StatusChip({ chip, title }: { chip: Chip; title?: string }) {
  return <span className={`${styles.chip} ${styles[chip.tone]}`} title={title}>{chip.label}</span>;
}
