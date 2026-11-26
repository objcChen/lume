package com.streetwriters.notesnook
 
import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.Dns
import org.wonday.orientation.OrientationActivityLifecycle;
class MainApplication : Application(), ReactApplication {
    override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Packages that cannot be autolinked yet can be added manually here, for example:
          // add(MyReactNativePackage())
          add(NNativeModulePackage());
        },
    )
  }
 
  override fun onCreate() {
    super.onCreate()
    if (packageName == "cn.objchen.family.notesnook.android") {
      OkHttpClientProvider.setOkHttpClientFactory {
        OkHttpClientProvider.createClientBuilder(applicationContext)
          .dns(FamilyLanDns(Dns.SYSTEM))
          .build()
      }
    }
      registerActivityLifecycleCallbacks(OrientationActivityLifecycle.getInstance());
    loadReactNative(this)
  }
}
