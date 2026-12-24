import { createRoot } from "react-dom/client";
import { Workspace } from "./Workspace.tsx";
import { useQuery } from "./useQuery.ts";
import "./styles.css";

function App() {
  return <Workspace {...useQuery()} />;
}

createRoot(document.getElementById("root")!).render(<App />);
