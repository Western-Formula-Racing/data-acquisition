import { Navigate, useLocation } from "react-router";

/** CAN Trace is now a Dashboard tab; old links keep their filter. */
export default function TraceRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  params.set("tab", "trace");
  return <Navigate replace to={`/dashboard?${params}`} />;
}
