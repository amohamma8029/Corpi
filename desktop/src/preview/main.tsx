import { createRoot } from "react-dom/client";
import { WorkspacePreview } from "./WorkspacePreview";
import "../styles.css";
import "../workspace/workspace.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing preview root.");
createRoot(root).render(<WorkspacePreview />);
