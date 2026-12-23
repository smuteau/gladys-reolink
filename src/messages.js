// -----------------------------------------------------------------------------
// Every message this integration shows to the user, in the four languages of
// Gladys (en, fr, de, es).
//
// Gathered here rather than inline in `index.js`: a message added in English
// only would show up in English in a German interface, and keeping them side by
// side is what makes a missing translation visible in review. The manifest test
// checks that every entry carries the four languages.
//
// The connection status and the action results take a `{ en, fr, de, es }`
// object; Gladys picks the user's language and falls back to English.
// -----------------------------------------------------------------------------

/**
 * An error whose `message` is a multi-language object instead of a string.
 *
 * A message RETURNED by an action shows in green under its button, a THROWN one
 * in red. The SDK relays `message` untouched and the Configuration screen picks
 * the user's language in it, as it does for a success: the red message is
 * translated too. The logs keep the English text.
 */
export class ActionFailure extends Error {
  /** @param {{ en: string, fr: string, de: string, es: string }} text - The message. */
  constructor(text) {
    super(text.en);
    this.name = 'ActionFailure';
    this.message = text;
  }

  toString() {
    return `${this.name}: ${this.message.en}`;
  }
}

/**
 * Fail an action: the message shows in red under the button, in the user's
 * language.
 * @param {{ en: string, fr: string, de: string, es: string }} message - The message.
 * @returns {never} Always throws.
 * @example
 * fail(MESSAGES.noCameraCreated);
 */
export function fail(message) {
  throw new ActionFailure(message);
}

/**
 * Messages without parameters, and builders for the ones that carry values.
 * Values (camera names, error codes) are never translated.
 */
export const MESSAGES = {
  sweepHint: {
    en: 'You can also turn on the search of the whole local network, in the Advanced section.',
    fr: 'Vous pouvez aussi activer la recherche sur tout le réseau local, dans la section Avancé.',
    de: 'Sie können auch die Suche im gesamten lokalen Netzwerk einschalten, im Bereich „Erweitert“.',
    es: 'También puede activar la búsqueda en toda la red local, en la sección Avanzado.',
  },
  notConfigured: {
    en: 'Fill in the username and password of your cameras to find them.',
    fr: "Renseignez l'identifiant et le mot de passe de vos caméras pour les trouver.",
    de: 'Geben Sie den Benutzernamen und das Passwort Ihrer Kameras ein, um sie zu finden.',
    es: 'Introduzca el usuario y la contraseña de sus cámaras para encontrarlas.',
  },
  noCameraFound: {
    en: 'No camera found. Check that your cameras are powered on and reachable from Gladys, or enter their addresses manually.',
    fr: 'Aucune caméra trouvée. Vérifiez que vos caméras sont allumées et joignables depuis Gladys, ou saisissez leurs adresses manuellement.',
    de: 'Keine Kamera gefunden. Prüfen Sie, ob Ihre Kameras eingeschaltet und von Gladys aus erreichbar sind, oder geben Sie ihre Adressen manuell ein.',
    es: 'No se ha encontrado ninguna cámara. Compruebe que sus cámaras estén encendidas y sean accesibles desde Gladys, o introduzca sus direcciones manualmente.',
  },
  initFailed: {
    en: 'Initialization failed, check the integration logs.',
    fr: "L'initialisation a échoué, consultez les logs de l'intégration.",
    de: 'Die Initialisierung ist fehlgeschlagen, prüfen Sie die Protokolle der Integration.',
    es: 'La inicialización ha fallado, consulte los registros de la integración.',
  },
  testNotConfigured: {
    en: 'Fill in the username and password of your cameras first.',
    fr: "Renseignez d'abord l'identifiant et le mot de passe de vos caméras.",
    de: 'Geben Sie zuerst den Benutzernamen und das Passwort Ihrer Kameras ein.',
    es: 'Introduzca primero el usuario y la contraseña de sus cámaras.',
  },
  testNoAnswer: {
    en: 'No camera answered. Check that your cameras are powered on and on the same network as Gladys, or enter their addresses under "Camera addresses".',
    fr: "Aucune caméra n'a répondu. Vérifiez que vos caméras sont allumées et sur le même réseau que Gladys, ou saisissez leurs adresses dans « Adresses des caméras ».",
    de: 'Keine Kamera hat geantwortet. Prüfen Sie, ob Ihre Kameras eingeschaltet und im selben Netzwerk wie Gladys sind, oder geben Sie ihre Adressen unter „Kameraadressen“ ein.',
    es: 'Ninguna cámara ha respondido. Compruebe que sus cámaras estén encendidas y en la misma red que Gladys, o introduzca sus direcciones en «Direcciones de las cámaras».',
  },
  testAuthRefused: {
    en: 'Connection refused: check the username and password of your cameras.',
    fr: "Connexion refusée : vérifiez l'identifiant et le mot de passe de vos caméras.",
    de: 'Verbindung abgelehnt: Prüfen Sie den Benutzernamen und das Passwort Ihrer Kameras.',
    es: 'Conexión rechazada: compruebe el usuario y la contraseña de sus cámaras.',
  },
  noPtzCamera: {
    en: 'No camera with PTZ presets was found. Only motorized cameras have them.',
    fr: 'Aucune caméra avec des positions PTZ trouvée. Seules les caméras motorisées en possèdent.',
    de: 'Keine Kamera mit PTZ-Positionen gefunden. Nur motorisierte Kameras besitzen welche.',
    es: 'No se ha encontrado ninguna cámara con posiciones PTZ. Solo las cámaras motorizadas las tienen.',
  },
  noCameraCreated: {
    en: 'No camera created yet. Run a scan from the Discover screen first.',
    fr: "Aucune caméra créée pour l'instant. Lancez d'abord un scan depuis l'écran Découverte.",
    de: 'Noch keine Kamera angelegt. Starten Sie zuerst eine Suche im Bildschirm „Entdecken“.',
    es: 'Todavía no se ha creado ninguna cámara. Lance primero una búsqueda desde la pantalla Descubrir.',
  },
};

/**
 * Build the result of a successful connection test.
 * @param {number} count - How many cameras answered.
 * @param {object} details - Per-language summaries, already joined.
 * @returns {object} The multi-language message.
 * @example
 * testOk(2, { en: 'Garden (...)', fr: 'Jardin (...)', de: '...', es: '...' });
 */
export function testOk(count, details) {
  return {
    en: `Connection OK: ${count} camera(s) found — ${details.en}.`,
    fr: `Connexion OK : ${count} caméra(s) trouvée(s) — ${details.fr}.`,
    de: `Verbindung OK: ${count} Kamera(s) gefunden — ${details.de}.`,
    es: `Conexión correcta: ${count} cámara(s) encontrada(s) — ${details.es}.`,
  };
}

/**
 * Build the message for cameras that exist but keep their API closed.
 *
 * Its own message rather than "no camera found": the camera is right there,
 * often already streaming over RTSP, and what is missing is one switch in the
 * Reolink app that the user would otherwise never think of. Battery cameras
 * usually have no such switch at all (no server or port settings in the app):
 * said too, or their owner looks for a menu that does not exist.
 * @param {string[]} addresses - The addresses that did not answer.
 * @returns {object} The multi-language message.
 * @example
 * apiUnreachable(['192.168.1.42']);
 */
export function apiUnreachable(addresses) {
  const list = addresses.join(', ');
  return {
    en: `No answer from ${list}. Check the address, then in the Reolink app enable HTTP or HTTPS (Settings → Network → Advanced → Server settings): RTSP alone is not enough. A battery-powered camera usually has no such menu: it then needs a Reolink Home Hub.`,
    fr: `Aucune réponse de ${list}. Vérifiez l'adresse, puis dans l'application Reolink activez HTTP ou HTTPS (Paramètres → Réseau → Avancé → Paramètres du serveur) : RTSP seul ne suffit pas. Une caméra sur batterie n'a généralement pas ce menu : il faut alors passer par un Home Hub Reolink.`,
    de: `Keine Antwort von ${list}. Prüfen Sie die Adresse und aktivieren Sie dann in der Reolink-App HTTP oder HTTPS (Einstellungen → Netzwerk → Erweitert → Servereinstellungen): RTSP allein reicht nicht. Eine Kamera mit Akku hat dieses Menü meist nicht: Sie braucht dann einen Reolink Home Hub.`,
    es: `Sin respuesta de ${list}. Compruebe la dirección y, en la aplicación Reolink, active HTTP o HTTPS (Ajustes → Red → Avanzado → Ajustes del servidor): RTSP por sí solo no basta. Una cámara con batería no suele tener este menú: necesita entonces un Home Hub de Reolink.`,
  };
}

/**
 * Name the cameras that refused the username or password.
 *
 * With the addresses: cameras with different passwords otherwise leave a
 * message that never says which one to fix.
 * @param {string[]} addresses - The addresses that refused the login.
 * @returns {object} The multi-language message.
 * @example
 * authRefused(['192.168.1.42']);
 */
export function authRefused(addresses) {
  const list = addresses.join(', ');
  return {
    en: `Username or password refused by ${list}. Check them, or enter the account of each camera under "Accounts per camera".`,
    fr: `Identifiant ou mot de passe refusé par ${list}. Vérifiez-les, ou indiquez le compte de chaque caméra dans « Comptes par caméra ».`,
    de: `Benutzername oder Passwort von ${list} abgelehnt. Prüfen Sie sie, oder geben Sie das Konto jeder Kamera unter „Konten pro Kamera“ ein.`,
    es: `Usuario o contraseña rechazados por ${list}. Compruébelos, o introduzca la cuenta de cada cámara en «Cuentas por cámara».`,
  };
}

/**
 * Name the cameras found while no username or password is filled in.
 *
 * The search needs no password: telling what it found shows that it works,
 * and what is missing to add the cameras.
 * @param {string[]} addresses - The addresses where a Reolink answered.
 * @returns {object} The multi-language message.
 * @example
 * passwordNeeded(['192.168.1.42']);
 */
export function passwordNeeded(addresses) {
  const list = addresses.join(', ');
  return {
    en: `Reolink camera(s) found at ${list}. Fill in the username and password of your cameras to read what they can do and add them to Gladys.`,
    fr: `Caméra(s) Reolink trouvée(s) à ${list}. Renseignez l'identifiant et le mot de passe de vos caméras pour lire leurs fonctionnalités et les ajouter à Gladys.`,
    de: `Reolink-Kamera(s) unter ${list} gefunden. Geben Sie den Benutzernamen und das Passwort Ihrer Kameras ein, um ihre Funktionen zu lesen und sie zu Gladys hinzuzufügen.`,
    es: `Cámara(s) Reolink encontrada(s) en ${list}. Introduzca el usuario y la contraseña de sus cámaras para leer sus funciones y añadirlas a Gladys.`,
  };
}

/**
 * Point out the Reolink devices found with HTTP and HTTPS off.
 *
 * They answer the Reolink app, so they ARE there: what is missing is the server
 * this integration talks to, and the switch is in the Reolink app.
 * @param {string[]} addresses - The addresses found by the network sweep.
 * @returns {object} The multi-language message.
 * @example
 * apiOff(['192.168.1.42']);
 */
export function apiOff(addresses) {
  const list = addresses.join(', ');
  return {
    en: `Reolink device(s) found at ${list}, with HTTP and HTTPS off. In the Reolink app, turn on HTTP or HTTPS (Settings → Network → Advanced → Server settings), plus RTSP for the live view and ONVIF for instant detections.`,
    fr: `Appareil(s) Reolink trouvé(s) à ${list}, avec HTTP et HTTPS désactivés. Dans l'application Reolink, activez HTTP ou HTTPS (Paramètres → Réseau → Avancé → Paramètres du serveur), ainsi que RTSP pour la vidéo en direct et ONVIF pour les détections instantanées.`,
    de: `Reolink-Gerät(e) unter ${list} gefunden, mit deaktiviertem HTTP und HTTPS. Aktivieren Sie in der Reolink-App HTTP oder HTTPS (Einstellungen → Netzwerk → Erweitert → Servereinstellungen), dazu RTSP für das Livebild und ONVIF für sofortige Erkennungen.`,
    es: `Dispositivo(s) Reolink encontrado(s) en ${list}, con HTTP y HTTPS desactivados. En la aplicación Reolink, active HTTP o HTTPS (Ajustes → Red → Avanzado → Ajustes del servidor), además de RTSP para el vídeo en directo y ONVIF para las detecciones instantáneas.`,
  };
}

/**
 * Name the devices that are the same camera, created again after each reboot.
 *
 * The camera is left out of the Discover tab until the user keeps one device:
 * this message is the only place where its absence is explained.
 * @param {Array<{ model: string, ip: string, names: string[] }>} duplicates -
 * One entry per camera, with the names of its devices.
 * @returns {object} The multi-language message.
 * @example
 * duplicateDevices([{ model: 'Reolink Video Doorbell PoE', ip: '192.168.1.42', names: ['Doorbell', 'Doorbell 2'] }]);
 */
export function duplicateDevices(duplicates) {
  const list = (open, close) =>
    duplicates
      .map(
        ({ model, ip, names }) =>
          `${names.map((name) => `${open}${name}${close}`).join(', ')} (${model}, ${ip})`,
      )
      .join(' ; ');
  return {
    en: `Several devices match the same camera: ${list('"', '"')}. Keep the one you want, delete the others in the Devices tab, then run a scan in the Discover tab. Until then, this camera does not appear in Discover.`,
    fr: `Plusieurs appareils correspondent à la même caméra : ${list('« ', ' »')}. Gardez celui que vous voulez, supprimez les autres dans l'onglet Appareils, puis lancez un scan dans l'onglet Découverte. D'ici là, cette caméra n'apparaît pas dans Découverte.`,
    de: `Mehrere Geräte gehören zur selben Kamera: ${list('„', '“')}. Behalten Sie das gewünschte Gerät, löschen Sie die anderen im Tab „Geräte“ und starten Sie dann eine Suche im Tab „Entdecken“. Bis dahin erscheint diese Kamera nicht unter „Entdecken“.`,
    es: `Varios dispositivos corresponden a la misma cámara: ${list('«', '»')}. Conserve el que quiera, elimine los demás en la pestaña Dispositivos y lance una búsqueda en la pestaña Descubrir. Hasta entonces, esta cámara no aparece en Descubrir.`,
  };
}

/**
 * Put several multi-language messages one after the other.
 * @param {...object} messages - Messages `{ en, fr, de, es }`.
 * @returns {object} One message, the sentences of each language joined.
 * @example
 * joinMessages(apiUnreachable(['192.168.1.42']), apiOff(['192.168.1.43']));
 */
export function joinMessages(...messages) {
  return Object.fromEntries(
    Object.keys(messages[0]).map((language) => [
      language,
      messages.map((message) => message[language]).join(' '),
    ]),
  );
}

/**
 * Build the result of a failed connection test.
 * @param {string} reason - The technical reason, left untranslated.
 * @returns {object} The multi-language message.
 * @example
 * testFailed('REOLINK_TIMEOUT');
 */
export function testFailed(reason) {
  return {
    en: `Connection failed: ${reason}`,
    fr: `Échec de la connexion : ${reason}`,
    de: `Verbindung fehlgeschlagen: ${reason}`,
    es: `Error de conexión: ${reason}`,
  };
}

/**
 * The per-camera notes of the connection test: what is worth knowing about a
 * camera beyond "it answered", in each language.
 */
export const CAMERA_NOTES = {
  onvif: {
    en: 'instant detections (ONVIF)',
    fr: 'détections instantanées (ONVIF)',
    de: 'sofortige Erkennungen (ONVIF)',
    es: 'detecciones instantáneas (ONVIF)',
  },
  polled: {
    en: 'detections checked periodically',
    fr: 'détections vérifiées périodiquement',
    de: 'Erkennungen werden regelmäßig abgefragt',
    es: 'detecciones comprobadas periódicamente',
  },
  rtspDisabled: {
    en: 'RTSP disabled: no live view',
    fr: 'RTSP désactivé : pas de vidéo en direct',
    de: 'RTSP deaktiviert: keine Live-Ansicht',
    es: 'RTSP desactivado: sin vídeo en directo',
  },
};

/**
 * The note of a doorbell that has chimes, in the connection test.
 * @param {string[]} names - The names of its chimes.
 * @returns {object} The multi-language note.
 * @example
 * chimesNote(['Hall']); // { en: 'chime: Hall', … }
 */
export function chimesNote(names) {
  const list = names.join(', ');
  const several = names.length > 1;
  return {
    en: `${several ? 'chimes' : 'chime'}: ${list}`,
    fr: `${several ? 'carillons' : 'carillon'} : ${list}`,
    de: `${several ? 'Türgongs' : 'Türgong'}: ${list}`,
    es: `${several ? 'timbres' : 'timbre'}: ${list}`,
  };
}

/**
 * Build the list of saved PTZ presets.
 * @param {Array<{ name: string, presets: Array<{ id: number, name: string }>|null, error?: string }>} cameras -
 * One entry per camera: its presets, or null with an error when unreadable.
 * @returns {object} The multi-language message.
 * @example
 * presetList([{ name: 'Gate', presets: [{ id: 1, name: 'Door' }] }]);
 */
export function presetList(cameras) {
  const words = {
    en: { title: 'Saved presets', none: 'no preset saved yet', unreadable: 'unreadable' },
    fr: {
      title: 'Positions enregistrées',
      none: 'aucune position enregistrée',
      unreadable: 'illisible',
    },
    de: {
      title: 'Gespeicherte Positionen',
      none: 'noch keine Position gespeichert',
      unreadable: 'nicht lesbar',
    },
    es: {
      title: 'Posiciones guardadas',
      none: 'ninguna posición guardada todavía',
      unreadable: 'ilegible',
    },
  };
  return Object.fromEntries(
    Object.entries(words).map(([language, word]) => {
      const lines = cameras.map((camera) => {
        if (!camera.presets) {
          return `${camera.name}: ${word.unreadable} (${camera.error})`;
        }
        if (camera.presets.length === 0) {
          return `${camera.name}: ${word.none}`;
        }
        return `${camera.name}: ${camera.presets.map((preset) => `${preset.id} = ${preset.name}`).join(', ')}`;
      });
      return [language, `${word.title} — ${lines.join(' | ')}`];
    }),
  );
}

/**
 * Build the result of the "refresh the images" action.
 * @param {number} published - How many images were published.
 * @param {string[]} failures - The cameras that could not be captured.
 * @returns {object} The multi-language message.
 * @example
 * refreshResult(2, ['Garage']);
 */
export function refreshResult(published, failures) {
  const failed = failures.join(', ');
  if (failures.length === 0) {
    return {
      en: `${published} image(s) refreshed.`,
      fr: `${published} image(s) rafraîchie(s).`,
      de: `${published} Bild(er) aktualisiert.`,
      es: `${published} imagen(es) actualizada(s).`,
    };
  }
  return {
    en: `${published} image(s) refreshed. Failed: ${failed}.`,
    fr: `${published} image(s) rafraîchie(s). Échec : ${failed}.`,
    de: `${published} Bild(er) aktualisiert. Fehlgeschlagen: ${failed}.`,
    es: `${published} imagen(es) actualizada(s). Error: ${failed}.`,
  };
}

/**
 * The texts of the dashboard widgets. The core asks for a widget content in
 * the user's language, so each widget picks its texts here; values (camera
 * and preset names) are never translated.
 */
export const WIDGET_TEXTS = {
  kinds: {
    motion: { en: 'Motion', fr: 'Mouvement', de: 'Bewegung', es: 'Movimiento' },
    people: { en: 'Person', fr: 'Personne', de: 'Person', es: 'Persona' },
    vehicle: { en: 'Vehicle', fr: 'Véhicule', de: 'Fahrzeug', es: 'Vehículo' },
    animal: { en: 'Animal', fr: 'Animal', de: 'Tier', es: 'Animal' },
    doorbell: { en: 'Doorbell', fr: 'Sonnette', de: 'Türklingel', es: 'Timbre' },
  },
  now: { en: 'now', fr: 'en cours', de: 'jetzt', es: 'ahora' },
  never: { en: 'none', fr: 'aucune', de: 'keine', es: 'ninguna' },
  noDetection: {
    en: 'No detection',
    fr: 'Aucune détection',
    de: 'Keine Erkennung',
    es: 'Ninguna detección',
  },
  offline: { en: 'Offline', fr: 'Hors ligne', de: 'Offline', es: 'Sin conexión' },
  noImage: {
    en: 'No image yet',
    fr: "Pas encore d'image",
    de: 'Noch kein Bild',
    es: 'Todavía no hay imagen',
  },
  imageAlt: {
    en: 'Last image of',
    fr: 'Dernière image de',
    de: 'Letztes Bild von',
    es: 'Última imagen de',
  },
  battery: { en: 'Battery', fr: 'Batterie', de: 'Akku', es: 'Batería' },
  newImage: { en: 'New image', fr: 'Nouvelle image', de: 'Neues Bild', es: 'Imagen nueva' },
  spotlightOn: {
    en: 'Turn the spotlight on',
    fr: 'Allumer le projecteur',
    de: 'Scheinwerfer einschalten',
    es: 'Encender el foco',
  },
  spotlightOff: {
    en: 'Turn the spotlight off',
    fr: 'Éteindre le projecteur',
    de: 'Scheinwerfer ausschalten',
    es: 'Apagar el foco',
  },
  siren: { en: 'Siren', fr: 'Sirène', de: 'Sirene', es: 'Sirena' },
  sirenStop: {
    en: 'Stop the siren',
    fr: 'Arrêter la sirène',
    de: 'Sirene stoppen',
    es: 'Detener la sirena',
  },
  preset: { en: 'Preset', fr: 'Préréglage', de: 'Position', es: 'Posición' },
  refreshImages: {
    en: 'Refresh the images',
    fr: 'Rafraîchir les images',
    de: 'Bilder aktualisieren',
    es: 'Actualizar las imágenes',
  },
  cameraGone: {
    en: 'This camera is no longer in Gladys: choose another one in the widget settings.',
    fr: "Cette caméra n'est plus dans Gladys : choisissez-en une autre dans les réglages du widget.",
    de: 'Diese Kamera ist nicht mehr in Gladys: Wählen Sie in den Einstellungen des Widgets eine andere.',
    es: 'Esta cámara ya no está en Gladys: elija otra en los ajustes del widget.',
  },
  chooseCamera: {
    en: 'Choose a camera in the widget settings.',
    fr: 'Choisissez une caméra dans les réglages du widget.',
    de: 'Wählen Sie in den Einstellungen des Widgets eine Kamera.',
    es: 'Elija una cámara en los ajustes del widget.',
  },
  noCamera: {
    en: 'No Reolink camera in Gladys yet.',
    fr: 'Aucune caméra Reolink dans Gladys pour le moment.',
    de: 'Noch keine Reolink-Kamera in Gladys.',
    es: 'Todavía no hay ninguna cámara Reolink en Gladys.',
  },
  presetNeeded: {
    en: 'Choose a preset.',
    fr: 'Choisissez un préréglage.',
    de: 'Wählen Sie eine Position.',
    es: 'Elija una posición.',
  },
  camera: { en: 'Camera', fr: 'Caméra', de: 'Kamera', es: 'Cámara' },
  type: { en: 'Type', fr: 'Type', de: 'Typ', es: 'Tipo' },
  allCameras: { en: 'All', fr: 'Toutes', de: 'Alle', es: 'Todas' },
  allTypes: { en: 'All', fr: 'Tous', de: 'Alle', es: 'Todos' },
  older: { en: 'Older', fr: 'Plus ancienne', de: 'Älter', es: 'Más antigua' },
  newer: { en: 'Newer', fr: 'Plus récente', de: 'Neuer', es: 'Más reciente' },
  noOlder: {
    en: 'This is the oldest detection.',
    fr: "C'est la détection la plus ancienne.",
    de: 'Das ist die älteste Erkennung.',
    es: 'Es la detección más antigua.',
  },
  noNewer: {
    en: 'This is the newest detection.',
    fr: "C'est la détection la plus récente.",
    de: 'Das ist die neueste Erkennung.',
    es: 'Es la detección más reciente.',
  },
  noDetectionImage: {
    en: 'No detection image yet: each new detection adds its image here.',
    fr: "Pas encore d'image de détection : chaque nouvelle détection ajoute la sienne ici.",
    de: 'Noch kein Erkennungsbild: Jede neue Erkennung fügt hier ihr Bild hinzu.',
    es: 'Todavía no hay imagen de detección: cada nueva detección añade la suya aquí.',
  },
};

/**
 * Say that what was chosen is a chime: Gladys lists every device of the
 * integration where a camera is asked for, and cannot leave the chimes out.
 * @param {string[]} names - The names of the chimes chosen.
 * @returns {object} The multi-language text.
 * @example
 * chimeNotCamera(['Hall']); // { en: '"Hall" is a chime, not a camera.', … }
 */
export function chimeNotCamera(names) {
  const list = (open, close) => names.map((name) => `${open}${name}${close}`).join(', ');
  return names.length > 1
    ? {
        en: `Chimes, not cameras: ${list('"', '"')}.`,
        fr: `Des carillons, pas des caméras : ${list('« ', ' »')}.`,
        de: `Türgongs, keine Kameras: ${list('„', '“')}.`,
        es: `Timbres, no cámaras: ${list('«', '»')}.`,
      }
    : {
        en: `${list('"', '"')} is a chime, not a camera.`,
        fr: `${list('« ', ' »')} est un carillon, pas une caméra.`,
        de: `${list('„', '“')} ist ein Türgong, keine Kamera.`,
        es: `${list('«', '»')} es un timbre, no una cámara.`,
      };
}

/**
 * Where the detection shown stands among the matching ones, newest first.
 * @param {number} rank - Its rank, 1 for the newest.
 * @param {number} total - How many match.
 * @returns {object} The multi-language text.
 * @example
 * widgetPosition(2, 8); // { en: '2 of 8', fr: '2 sur 8', de: '2 von 8', es: '2 de 8' }
 */
export function widgetPosition(rank, total) {
  return {
    en: `${rank} of ${total}`,
    fr: `${rank} sur ${total}`,
    de: `${rank} von ${total}`,
    es: `${rank} de ${total}`,
  };
}

/**
 * The toast shown after a widget button, in the four languages.
 * @param {'imageTaken'|'sirenOn'|'sirenOff'|'presetMoving'} what - What was done.
 * @param {string} name - The camera name.
 * @param {string} [preset] - The preset name, for `presetMoving`.
 * @returns {object} The multi-language message.
 * @example
 * widgetDone('imageTaken', 'Garage');
 */
export function widgetDone(what, name, preset = '') {
  switch (what) {
    case 'sirenOn':
      return {
        en: `Siren of ${name} on.`,
        fr: `Sirène de ${name} déclenchée.`,
        de: `Sirene von ${name} eingeschaltet.`,
        es: `Sirena de ${name} activada.`,
      };
    case 'sirenOff':
      return {
        en: `Siren of ${name} off.`,
        fr: `Sirène de ${name} arrêtée.`,
        de: `Sirene von ${name} ausgeschaltet.`,
        es: `Sirena de ${name} detenida.`,
      };
    case 'presetMoving':
      return {
        en: `${name} moves to "${preset}".`,
        fr: `${name} part vers « ${preset} ».`,
        de: `${name} fährt zu „${preset}“.`,
        es: `${name} se dirige a «${preset}».`,
      };
    default:
      return {
        en: `New image of ${name}.`,
        fr: `Nouvelle image de ${name}.`,
        de: `Neues Bild von ${name}.`,
        es: `Imagen nueva de ${name}.`,
      };
  }
}

/**
 * Why a widget button failed, as a plain sentence in the four languages.
 *
 * The capture and the commands fail with codes (`REOLINK_BATTERY_TOO_LOW:5%`):
 * the ones a user can act on get a sentence, the others are shown as they are.
 * @param {string} name - The camera name.
 * @param {Error} error - The failure.
 * @returns {object} The multi-language message.
 * @example
 * widgetFailure('Garage', new Error('REOLINK_BATTERY_TOO_LOW:5%'));
 */
export function widgetFailure(name, error) {
  const reason = String(error?.message || error);
  const battery = /^REOLINK_BATTERY_TOO_LOW:(\d+)%/.exec(reason);
  if (battery) {
    return {
      en: `The battery of ${name} is too low (${battery[1]}%): no image is taken, to spare it.`,
      fr: `La batterie de ${name} est trop faible (${battery[1]} %) : aucune image n'est prise, pour la préserver.`,
      de: `Der Akku von ${name} ist zu schwach (${battery[1]} %): Es wird kein Bild aufgenommen, um ihn zu schonen.`,
      es: `La batería de ${name} está demasiado baja (${battery[1]} %): no se toma ninguna imagen, para preservarla.`,
    };
  }
  if (reason.startsWith('REOLINK_CAMERA_ADDRESS_UNKNOWN')) {
    return {
      en: `The address of ${name} is unknown: search for the cameras again.`,
      fr: `L'adresse de ${name} est inconnue : relancez la recherche des caméras.`,
      de: `Die Adresse von ${name} ist unbekannt: Starten Sie die Suche nach den Kameras erneut.`,
      es: `La dirección de ${name} es desconocida: vuelva a lanzar la búsqueda de las cámaras.`,
    };
  }
  return {
    en: `${name} did not answer (${reason}).`,
    fr: `${name} n'a pas répondu (${reason}).`,
    de: `${name} hat nicht geantwortet (${reason}).`,
    es: `${name} no ha respondido (${reason}).`,
  };
}
