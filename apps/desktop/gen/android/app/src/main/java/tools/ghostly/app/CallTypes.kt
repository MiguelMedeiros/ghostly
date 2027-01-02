package tools.ghostly.app

import android.content.pm.ServiceInfo

/**
 * The foreground-service types the call service (CallService.kt) runs with. Android 11 and up let an app out of sight
 * use the microphone (or the camera) only from a foreground service of that type, and Android 14 and up start one of
 * those types only once its permission is granted (else SecurityException, and the app ends). So: the microphone when
 * the person allowed it, and the camera too while the call sends its picture and the camera is allowed. No microphone
 * allowed (a group call joined muted, listened to without ever talking): media playback, which keeps the call and its
 * sound going out of sight and asks for no permission; the microphone comes once it is allowed, the app in front.
 * Below Android 11 any foreground service keeps the microphone: the manifest's types. Plain Kotlin, so a JVM unit test
 * reads it.
 */
object CallTypes {
  fun of(sdk: Int, microphone: Boolean, camera: Boolean, video: Boolean): Int {
    if (sdk < 30) return ServiceInfo.FOREGROUND_SERVICE_TYPE_MANIFEST
    var types = if (microphone) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    if (video && camera) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
    return types
  }

  /** Whether a service of these types keeps the microphone out of sight: one that only listens does not. */
  fun talks(types: Int): Boolean = types and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE != 0
}
