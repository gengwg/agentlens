export const isLoopback = (bind: string) => bind === "127.0.0.1" || bind === "localhost" || bind === "::1";
// The name in a Host header, without its port.
export const hostName = (host: string) => {
  const value = host.trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end < 0 ? null : value.slice(1, end);
  }
  return value.split(":", 1)[0] || null;
};
