import { useAppStore } from "../stores/appStore";

export default function StatusBar() {
  const clips = useAppStore((state) => state.clips);

  return (
    <div className="status-bar">
      <div className="status-item">
        <span>
          {clips.length} clip{clips.length !== 1 ? "s" : ""}
        </span>
      </div>
    </div>
  );
}
