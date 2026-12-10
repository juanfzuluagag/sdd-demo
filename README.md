# SDD para SugarCRM con OpenAI Agents SDK

Demo local en TypeScript: **Technical Lead → Dev → instalador API → validador web**, con tareas, skills oficiales y revisión humana. Destino configurado: **https://crmvardidev.sugarondemand.com — Sugar 26.2.1**. La edición `ENT` es un valor inicial que se debe confirmar en About.

## Ramas del repositorio

- `sdd-demo-client`: demo original orientada al cliente, con perfiles de Codex; otros clientes requieren adaptación.
- `sdd-demo-sdk`: esta implementación con OpenAI Agents SDK.

La validación web legacy sigue siendo experimental: los videos de recorridos bloqueados no acreditan aceptación.

## Ejecutar

Requiere Node >=24, acceso a los modelos OpenAI configurados y `agent-browser` con Chrome instalado.

```bash
npm install
cp .env.example .env
# Completar .env localmente; no se versiona.
npm run demo -- --file examples/request.json
# Alternativa: el Lead crea las tareas desde un objetivo.
npm run demo -- --prompt "Agregar una personalización upgrade-safe para Accounts"
```

Variables necesarias:

| Variable | Uso |
| --- | --- |
| `OPENAI_API_KEY` | Llamadas al SDK de OpenAI |
| `SUGAR_USERNAME`, `SUGAR_PASSWORD` | Acceso Sugar del instalador y login web del validador |
| `SUGAR_URL`, `SUGAR_VERSION`, `SUGAR_FLAVOR` | Destino y compatibilidad del paquete |
| `SUGAR_ACCESS_TOKEN` | Opcional: token de administrador para la API en lugar de username/password |
| `SUGAR_PLATFORM` | `sdd_demo`; registrar en Admin → API Platforms para el login OAuth |
| `SUGAR_AUTH_ORIGINS` | Orígenes HTTPS de identidad permitidos; configurado el login regional observado de Sugar |
| `SUGAR_BROWSER_STATE` | Opcional: estado autenticado local para SSO/MFA en lugar de login web por contraseña |

El token de API no autentica automáticamente el navegador. Para validar la web se necesitan usuario/contraseña o un estado web autenticado. Las credenciales no se pasan a los modelos ni a los logs; `.env` y `.auth/` están ignorados. Los logs y capturas sí pueden contener datos visibles de CRM.

El instalador necesita permisos administrativos de Module Loader. `SUGAR_API_VERSION` usa `v11_8`, versión mínima documentada de estos endpoints, y se puede ajustar. No se deshabilita el Package Scanner.

Instalar el navegador si falta:

```bash
npm install -g agent-browser
agent-browser install
```

Para SSO/MFA, abrir una sesión propia y guardar su estado después de iniciar sesión manualmente:

```bash
mkdir -p .auth
agent-browser --session sugar-login --headed open https://crmvardidev.sugarondemand.com
# Iniciar sesión en la ventana; después:
agent-browser --session sugar-login state save .auth/sugar.json
agent-browser --session sugar-login close
# En .env: SUGAR_BROWSER_STATE=/ruta/absoluta/al/proyecto/.auth/sugar.json
```

## Flujo y aprobación humana

La definición ejecutable está en **`src/workflow.ts`**. La coordinación es explícita en código: cada agente recibe solo su solicitud, plan y artefactos. No son handoffs nativos del SDK.

```mermaid
flowchart TD
  I[Prompt o JSON] --> L[Lead: tareas, skills y checks web]
  L --> H1[Humano aprueba el plan]
  H1 --> D[Dev: archivos custom/]
  D --> B[Builder: análisis estático y ZIP MLP]
  B --> R[Lead revisa código y paquete]
  R -->|Correcciones| D
  R --> H2[Humano aprueba ZIP, SHA-256 y destino]
  H2 --> A[Instalador: upload + install por API]
  A --> V[Validador: web On-Demand y evidencias]
  V --> H3[Humano acepta, rechaza o solicita mejoras]
  H3 -->|Mejoras| L
  H3 -->|Aceptar con checks conformes| F[Completado]
```

En las tres puertas: **a** aprobar, **r** rechazar, **m** solicitar mejoras, **p** guardar y pausar. Sin terminal interactiva se pausa. No hay autoaprobación. Mejoras crean otra versión del plan; una nueva entrega requiere otra aprobación de instalación. Rechazar después de instalar no desinstala el paquete.

Cada transferencia produce `DELEGACIÓN`, `ENTRADA_ENTREGADA` y `RESULTADO`, con IDs y remitente/destinatario. El instalador tiene una herramienta sin parámetros que solo puede instalar el ZIP y destino aprobados. El validador recibe el recibo y los checks del plan, navega, captura snapshots y screenshots, y devuelve un resultado por check con IDs de evidencia. Evidencias ausentes o inventadas impiden la aceptación.

```bash
# Otra terminal: ver delegaciones y resultados en vivo.
tail -f "$(cat runs/latest.txt)/demo.log"
# Reanudar una ejecución pausada usando su ruta.
npm run demo -- --resume runs/<id>
```

Se guardan `state.json`, `events.jsonl`, `demo.log`, `packages/` y `evidence/`. El destino se fija al iniciar. Las ejecuciones del anterior ejemplo de cupones no son compatibles con este esquema v2.

## Agentes y skills

Definidos en **`src/agents.ts`**. Modelos configurables por las variables `LEAD_MODEL`, `DEV_MODEL`, `INSTALLER_MODEL` y `VALIDATOR_MODEL`.

| Agente | Modelo | Esfuerzo | Skills |
| --- | --- | --- | --- |
| Technical Lead | `gpt-6.2-sol` | medium | feature-generator, mlp-anatomy y las seleccionadas en el plan |
| Dev | `gpt-6.2-sol` | medium | package-build y las seleccionadas en el plan |
| Instalador | `gpt-6.1-terra` | low | mlp-anatomy + instrucciones locales de instalación |
| Validador | `gpt-6.1-terra` | medium | studio-debugging, ui-customization y las del plan |

Sol se ocupa del diseño/código; Terra maneja la instalación acotada y la interacción web. Esta elección todavía requiere evaluación con una ejecución autenticada real.

Las **19 skills** y sus referencias/templates/prompts están en `vendor/sugarcrm/`, copiadas sin modificar desde el repositorio de SugarCRM Developers, commit `32c76772e41c1a2d2ccb2a0398b918e97371dd31`. Se conservan licencia MIT y procedencia en `UPSTREAM.json`. El Lead conoce el catálogo; las skills seleccionadas se cargan realmente en las instrucciones, y `read_sugar_reference` permite consultar recursos adicionales.

Las reglas locales en `skills/` prevalecen sobre ejemplos upstream: aprobación humana obligatoria, salidas JSON y builder controlado. Algunos prompts upstream dicen generar sin revisión; eso no elimina nuestras puertas. El template simple upstream contiene dos aperturas PHP; no lo ejecutamos ni copiamos ciegamente.

## Alcance del MVP

- Personalizaciones copiables bajo `src/custom/`: Extension Framework, hooks, endpoints y Sidecar. Sin modificaciones de core ni scripts post-install.
- Cada paquete contiene código, manifest, version y un `pack.php` propio. El ZIP se construye en Node sin ejecutar PHP generado. El builder PHP queda disponible para reconstruir con PHP + ZipArchive.
- Análisis sintáctico de PHP con `php-parser`, JavaScript con Node y JSON; **no equivale a ejecutar Sugar, `php -l` ni el Package Scanner**. No hay PHP nativo disponible en el entorno donde se verificó esta demo.
- Módulos nuevos, relaciones con secciones especiales de installdefs e iconos quedan fuera del empaquetador actual, aunque sus skills están disponibles como referencia. Cambios a vistas existentes requieren sus metadatos actuales.
- El validador puede click/fill/select/press en los checks aprobados. Las mutaciones de registros deben estar descritas en esos checks; usa una instancia de desarrollo y registros de prueba. No se agrega rollback automático.
- Navegación explícita confinada a rutas hash del plan; se verifica el origen antes y después de las acciones. Se permite el origen de identidad configurado solo para autenticación; evidencias allí no satisfacen checks funcionales. No es aislamiento de red del navegador. Si aparece SSO/MFA, se requiere una sesión autenticada por el humano.
- El recibo API confirma que Sugar respondió con un ID instalado; la validación web posterior comprueba funcionalidad. Un corte/timeout deja un journal que **impide repetir automáticamente** upload/install: revisar Module Loader y reconciliar manualmente antes de continuar. No se considera éxito una respuesta incierta.
- Hasta tres entregas y un límite de llamadas por ejecución. Si se interrumpe una llamada a un agente, se repite esa etapa al reanudar; el journal de instalación evita duplicar esa operación.

## Pruebas y modo simulado

```bash
npm run check
npm test
npm run demo -- --mock --file examples/request.json
```

`--mock` usa una fixture fija de etiqueta de Accounts: genera un ZIP real y conserva las tres aprobaciones, pero **GPT, la instalación y la validación web son simulados**. No interpreta objetivos arbitrarios ni abre Sugar. Las pruebas automatizadas inyectan decisiones de prueba; la CLI nunca acepta en nombre del humano.

Fuentes: [skills de SugarCRM](https://github.com/sugarcrm-developers/ai-for-sugar-devs/tree/main/skills), [upload de paquetes](https://support.sugarai.com/documentation/sugar_developer/sugar_developer_guide_14.0/integration/web_services/rest_api/endpoints/administrationpackages_post/), [instalación de paquetes](https://support.sugarai.com/documentation/sugar_developer/sugar_developer_guide_25.2/integration/web_services/rest_api/endpoints/administrationpackagesfile_installinstall_get/).

## Video de las validaciones

La validación real graba automáticamente **MP4 por check** (puede haber varios segmentos), con cursor, navegación y acciones. El login con credenciales se pausa en la grabación. Se guardan también los videos parciales si el agente falla.

- Videos: `runs/<id>/evidence/videos/<check>-<id>.mp4`.
- Índice: `runs/<id>/validation-evidence.json`, relaciona checks, resultados, snapshots y videos con tamaño y SHA-256.
- La aceptación final exige video existente e íntegro por check, además de los demás criterios.
- `--mock` marca los videos como simulados y no genera archivos multimedia.

La grabación requiere `ffmpeg` en PATH con los encoders correspondientes (`brew install ffmpeg` en macOS). Las capturas pueden mostrar datos visibles de CRM.

Para comprobar la grabación sin OpenAI ni SugarCRM: `npm run test:video`. Abre una página local, realiza una acción, genera un MP4 y comprueba con `ffprobe` que contiene video y duración válida.
