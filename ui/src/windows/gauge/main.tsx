// Entry of the usage gauge (gauge.html).
import { createRoot } from "react-dom/client";
import "../../styles/desktop.css";
import "../../styles/windows.css";
import { Gauge } from "./Gauge";

createRoot(document.getElementById("root")!).render(<Gauge />);
