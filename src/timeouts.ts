// Límites independientes: una operación lenta no debe agotar antes su agente.
function seconds(name: string, fallback: number) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isFinite(value) || value < 1 || value > 3600) throw new Error(name + ' debe estar entre 1 y 3600 segundos');
  return value * 1000;
}
export const timeouts = {
  api: seconds('SUGAR_API_TIMEOUT_SECONDS', 120),
  install: seconds('SUGAR_INSTALL_TIMEOUT_SECONDS', 600),
  browser: seconds('SUGAR_BROWSER_TIMEOUT_SECONDS', 180),
  validation: seconds('SUGAR_VALIDATION_TIMEOUT_SECONDS', 1800),
};
