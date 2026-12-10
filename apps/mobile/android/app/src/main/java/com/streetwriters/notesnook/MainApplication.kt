package com.streetwriters.notesnook

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.ReactPackage
import com.facebook.react.ReactPackageTurboModuleManagerDelegate
import com.facebook.react.bridge.JSBundleLoader
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.common.build.ReactBuildConfig
import com.facebook.react.defaults.DefaultComponentsRegistry
import com.facebook.react.defaults.DefaultTurboModuleManagerDelegate
import com.facebook.react.fabric.ComponentFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import com.facebook.react.runtime.BindingsInstaller
import com.facebook.react.runtime.JSRuntimeFactory
import com.facebook.react.runtime.ReactHostDelegate
import com.facebook.react.runtime.ReactHostImpl
import com.facebook.react.runtime.hermes.HermesInstance
import com.streetwriters.notesnook.ota.LumeOtaManager
import okhttp3.Dns
import org.wonday.orientation.OrientationActivityLifecycle

class MainApplication : Application(), ReactApplication {
  @OptIn(UnstableReactNativeAPI::class)
  override val reactHost: ReactHost by lazy {
    val packages = PackageList(this).packages.apply {
      // Packages that cannot be autolinked yet can be added manually here, for example:
      // add(MyReactNativePackage())
      add(NNativeModulePackage())
    }
    val delegate = object : ReactHostDelegate {
      override val jsMainModulePath: String = "index"
      override val bindingsInstaller: BindingsInstaller? = null
      override val reactPackages: List<ReactPackage> = packages
      override val jsRuntimeFactory: JSRuntimeFactory = HermesInstance()
      override val jsBundleLoader: JSBundleLoader
        get() = LumeOtaManager.createBundleLoader(applicationContext)
      override val turboModuleManagerDelegateBuilder: ReactPackageTurboModuleManagerDelegate.Builder =
        DefaultTurboModuleManagerDelegate.Builder()

      override fun handleInstanceException(error: Exception) {
        LumeOtaManager.recordFatalBootException(applicationContext, error)
        throw error
      }
    }
    val componentFactory = ComponentFactory()
    DefaultComponentsRegistry.register(componentFactory)
    ReactHostImpl(
      applicationContext,
      delegate,
      componentFactory,
      true, /* allowPackagerServerAccess */
      ReactBuildConfig.DEBUG,
    )
  }

  override fun onCreate() {
    super.onCreate()
    if (packageName == "cn.objchen.lume.android") {
      OkHttpClientProvider.setOkHttpClientFactory {
        OkHttpClientProvider.createClientBuilder(applicationContext)
          .dns(FamilyLanDns(Dns.SYSTEM))
          .build()
      }
    }
    registerActivityLifecycleCallbacks(OrientationActivityLifecycle.getInstance())
    loadReactNative(this)
  }
}
