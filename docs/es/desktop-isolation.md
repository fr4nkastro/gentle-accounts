# Aislamiento de cuentas en GPUI

El plugin tiene un ejecutable opcional `gentle-accounts-gpui`. No sustituye a Gentle Shell: delega en la instalación de `gentle-shell` visible en el PATH de cada host. Las consultas de versión y los comandos de gestión son transparentes; cada arranque `--mode rpc` obtiene una home de agente privada del launcher existente.

## Configuración (opt-in)

Configura la variable `GENTLE_SHELL_BIN` del host que inicia los agentes con la ruta absoluta del launcher `gentle-accounts-gpui` (en Windows, su shim .cmd). El servidor de sesiones GPUI de cada host debe recibir esa variable al arrancar. En WSL con un servidor local de WSL, configúrala dentro de la distribución, no en el Windows anfitrión. No es un proxy de credenciales. El binario de Gentle Shell original debe permanecer en el PATH. Si el plugin se instala dentro de la home de Gentle Shell, el shim npm está normalmente en el directorio npm de esa home, no necesariamente en el PATH global.

No reemplaces el binario original ni la configuración de sesiones abiertas. Aplica la nueva configuración a nuevas sesiones tras terminar el trabajo activo. Si tu versión de GPUI no permite seleccionar el launcher de ese host, requiere una integración del host; no simules aislamiento con un perfil global.

## Comportamiento

- Cada tab nueva comienza en la cuenta de sesión predeterminada o, si no hay una, la cuenta global existente. Este arranque no cambia el perfil global.
- `/gentle-accounts` → **Use in this session** cambia únicamente el perfil de esa sesión privada, escribe su identificador en una entrada personalizada del historial y refresca el registro de modelos.
- La ruta de almacenamiento de los chats permanece estable; cuando GPUI reabre el archivo de sesión, se selecciona la cuenta guardada antes de iniciar el proceso. Los perfiles de modelos del Shell siguen siendo independientes.
- Para un chat antiguo sin cuenta guardada, selecciona explícitamente una cuenta con el menú (incluso si ya se muestra como activa) antes de enviar solicitudes.
- Fuera del launcher, la interfaz RPC bloquea el cambio de cuenta global para no alterar otras pestañas. Los comandos del menú y el CLI de terminal siguen pudiendo gestionar perfiles.
- No se incluyen tokens en las entradas del historial, ni se cambian automáticamente cuentas/planes por cuota. Las claves API globales conservan la semántica existente del plugin.
- Los subagentes deben heredar la home privada, no usar las credenciales de la home compartida.
- Precaución: sesiones simultáneas con la misma cuenta OAuth pueden todavía competir por refresh tokens, especialmente en Windows (límite preexistente). No confundir aislamiento de perfiles distintos con coordinación de renovación de una misma cuenta.

Pruebas: `npm test` y, con Gentle Shell real instalado, `node scripts/verify-desktop-rpc.mjs` usa perfiles ficticios temporales sin inferencia.

## Pausa por consumo observado

La pausa es opcional y comienza desactivada. Configúrala con `/gentle-accounts usage guard 80` (1–100), consulta el ajuste con `usage guard` y desactívala con `usage guard off`. El umbral se guarda por instalación, pero se aplica a la cuenta y proveedor de cada sesión aislada. Solo usa las cabeceras que el proveedor ya reportó; no consulta cuotas en vivo. Si no hay observación válida no inventa datos. Un reinicio conocido vencido deja de bloquear; sin reinicio, la observación solo cuenta durante 15 minutos.

Cuando se alcanza el umbral se avisa sin cortar la respuesta en curso. Antes de la siguiente solicitud se pausa. En una sesión interactiva, el selector permite esperar o elegir explícitamente otra cuenta; la lista no se ordena por cuotas. Nunca cambia cuentas por sí solo ni reenvía mensajes o adjuntos pendientes. También puedes abrir el selector con `/gentle-accounts usage guard choose`. Usa una cuenta autorizada para ese proyecto; elige esperar para respetar los límites de uso. Los procesos sin interfaz se pausan sin mostrar un selector. No altera el perfil global ni controla cuota real del proveedor.

## Perfiles de proveedores (experimental)

Los bundles combinan dos perfiles OAuth ya registrados, **sin cambiar la cuenta global**. Ejemplo con nombres ficticios:

```
/gentle-accounts bundle create trabajo trabajo-gpt trabajo-claude
/gentle-accounts bundle list
/gentle-accounts bundle use trabajo
```

También podés abrir `/gentle-accounts bundle` y seleccionar una combinación. Al elegirla, queda guardada la referencia en la conversación y se bloquean nuevas solicitudes hasta cerrar y reabrir **esa conversación** mediante el launcher GPUI. Así los workers que ya existían no cambian de identidad a mitad de ejecución. `bundle clear <cuenta>` vuelve a una cuenta normal después de reabrir. Se admiten OpenAI (`openai` o `openai-codex`) y Anthropic nativo; no Claude Bridge, API keys ni otros proveedores en este modo. Los perfiles de modelos de Gentle Shell siguen siendo independientes: elegí los roles de orquestador, worker y verificador en el perfil de modelos de la sesión. Un modelo de otro proveedor no se habilita automáticamente.

La copia privada del OAuth se construye explícitamente sólo para los dos proveedores. El uso observado se atribuye a la cuenta que sirve cada solicitud. No hay rotación automática ni reenvío al alcanzar límites, y el guard sigue aplicándose. Los cambios de login se hacen en los perfiles individuales. Evitá usar la misma cuenta OAuth simultáneamente en otros procesos si puede renovar el token: una actualización concurrente no se sobrescribe y conserva el home privado para recuperación. Si la definición o cuenta falta, el launcher rechaza la reapertura en vez de elegir otra. No se guarda ningún token en la conversación ni en la definición. Probá primero con cuentas ficticias; no fusionar hasta validar Windows y Kali.
