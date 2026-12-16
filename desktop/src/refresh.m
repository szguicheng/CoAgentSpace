#import <WebKit/WebKit.h>

// This WebKit preference is private. Keep the system default if the SPI changes.
@interface WKPreferences (RefreshRate)
+ (NSArray *)_features;
- (void)_setEnabled:(BOOL)enabled forFeature:(id)feature;
@end

void coagent_use_display_refresh_rate(WKWebView *webView) {
    WKPreferences *preferences = webView.configuration.preferences;
    if (![WKPreferences respondsToSelector:@selector(_features)] ||
        ![preferences respondsToSelector:@selector(_setEnabled:forFeature:)]) return;
    for (id feature in [WKPreferences _features]) {
        if ([feature respondsToSelector:@selector(key)] &&
            [[feature key] isEqualToString:@"PreferPageRenderingUpdatesNear60FPSEnabled"]) {
            [preferences _setEnabled:NO forFeature:feature];
            break;
        }
    }
}
