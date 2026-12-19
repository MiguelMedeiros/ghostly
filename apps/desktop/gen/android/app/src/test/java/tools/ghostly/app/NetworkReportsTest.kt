package tools.ghostly.app

import org.junit.Assert.assertEquals
import org.junit.Test

class NetworkReportsTest {
  private val wifi = setOf("192.168.1.20/24", "fe80::1/64")
  private val cell = setOf("10.0.2.16/24")

  @Test
  fun theNetworkThereWasAtStartIsNoChange() {
    // The API 35 emulator at every start: onAvailable, then that network's link properties, nothing changed.
    val reports = NetworkReports<String>()
    assertEquals(false, reports.available("wifi"))
    assertEquals(false, reports.linkProperties("wifi", wifi))
  }

  @Test
  fun aNewNetworkIsOneChangeNotTwo() {
    val reports = NetworkReports<String>()
    reports.available("wifi")
    reports.linkProperties("wifi", wifi)
    // Wi-Fi off on the emulator: the cell network comes, with its link properties right after.
    assertEquals(true, reports.available("cell"))
    assertEquals(false, reports.linkProperties("cell", cell))
    // And Wi-Fi back: one change again.
    assertEquals(true, reports.available("wifi"))
    assertEquals(false, reports.linkProperties("wifi", wifi))
  }

  @Test
  fun theSameNetworksAddressesChangingIsAChange() {
    val reports = NetworkReports<String>()
    reports.available("wifi")
    reports.linkProperties("wifi", wifi)
    // An IPv6 address the network gave since.
    assertEquals(true, reports.linkProperties("wifi", wifi + "2001:db8::20/64"))
    // Its DNS servers changed, or its routes: the same addresses.
    assertEquals(false, reports.linkProperties("wifi", wifi + "2001:db8::20/64"))
  }

  @Test
  fun anotherNetworksLinkPropertiesAreNotTheDefaultOnes() {
    val reports = NetworkReports<String>()
    reports.available("wifi")
    reports.linkProperties("wifi", wifi)
    assertEquals(false, reports.linkProperties("cell", cell))
    assertEquals(false, reports.linkProperties("wifi", wifi))
  }
}
