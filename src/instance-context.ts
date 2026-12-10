// Contexto confirmado por el usuario: los nombres visibles no sustituyen IDs técnicos.
export function instanceContext(url: string) {
  if (new URL(url).hostname !== 'crmvardidev.sugarondemand.com') return {};
  return {
    moduleLabels: { Accounts: 'Clientes y Prospectos' },
    studioNavigation: [
      'Abrir la ruta aprobada de Administración y localizar Studio en Herramientas de Desarrollo.',
      'Entrar en Studio; si aparece un iframe sin contenido, seleccionar su ref con frame y tomar otro snapshot.',
      'Elegir Clientes y Prospectos (ID técnico Accounts), después Campos.',
      'Localizar el nombre técnico exacto del campo y abrir sus propiedades sin editar ni guardar.',
      'Comprobar nombre, etiqueta, tipo, longitud y obligatoriedad; capturar la pantalla final.',
    ],
    navigationNote: 'El atajo Shift+Alt+Space no funciona en Studio legacy. Usar controles observados; no depender del atajo.',
    evidenceNote: 'Llegar a Administración no valida el campo. Si no se observan sus propiedades, el check debe quedar blocked.',
  };
}
