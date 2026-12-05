import styles from "./agent.module.css";

/** Shown in place of a tab that needs the platform database when the deployment has none. */
export default function PlatformNotice({ what }: { what: string }) {
  return (
    <div className={styles.unavailable}>
      <h2>{what} needs the agent platform</h2>
      <p>This deployment has no platform database yet. Ask the person who runs it to set AQD_PLATFORM_DATABASE_URL and run the migration. Browser skills keep working.</p>
    </div>
  );
}
