#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>

extern void coagent_notifications_alerts_error(const char *message);
extern void coagent_notifications_tapped(const char *project);

@interface CoAgentNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation CoAgentNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)_center
       willPresentNotification:(UNNotification *)_notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)_center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        id value = response.notification.request.content.userInfo[@"project"];
        if ([value isKindOfClass:[NSString class]]) {
            coagent_notifications_tapped([(NSString *)value UTF8String]);
        }
    }
    completionHandler();
}

@end

static CoAgentNotificationDelegate *notificationDelegate;

static void reportError(NSString *message) {
    coagent_notifications_alerts_error((message ?: @"Notification failed.").UTF8String);
}

static BOOL isAppBundle(void) {
    NSString *extension = NSBundle.mainBundle.bundleURL.pathExtension;
    return extension.length > 0 && [extension caseInsensitiveCompare:@"app"] == NSOrderedSame;
}

void coagent_notifications_install(void) {
    @autoreleasepool {
        if (!isAppBundle()) return;

        static dispatch_once_t once;
        dispatch_once(&once, ^{
            notificationDelegate = [CoAgentNotificationDelegate new];
            [UNUserNotificationCenter currentNotificationCenter].delegate = notificationDelegate;
        });
    }
}

void coagent_notifications_authorize(void) {
    @autoreleasepool {
        if (!isAppBundle()) {
            reportError(@"Notifications require the packaged CoAgentSpace .app.");
            return;
        }

        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionBadge
                             completionHandler:^(BOOL granted, NSError *error) {
            @autoreleasepool {
                if (error) {
                    reportError(error.localizedDescription);
                } else if (!granted) {
                    reportError(@"Notifications are disabled for CoAgentSpace in macOS System Settings.");
                }
            }
        }];
    }
}

// Called on the main thread even when notification banners are muted.
void coagent_set_dock_badge(NSUInteger unread) {
    NSDockTile *tile = NSApp.dockTile;
    tile.badgeLabel = unread ? @(unread).stringValue : nil;
    [tile display];
}

void coagent_notifications_show(const char *project, const char *title, const char *body) {
    @autoreleasepool {
        if (!isAppBundle()) {
            reportError(@"Notifications require the packaged CoAgentSpace .app.");
            return;
        }

        NSString *projectId = [NSString stringWithUTF8String:project];
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = [NSString stringWithUTF8String:title];
        content.body = [NSString stringWithUTF8String:body];
        content.userInfo = @{ @"project": projectId };

        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            @autoreleasepool {
                if (settings.authorizationStatus != UNAuthorizationStatusAuthorized &&
                    settings.authorizationStatus != UNAuthorizationStatusProvisional) {
                    reportError(@"Notifications are not authorized. Enable them in macOS System Settings.");
                    return;
                }

                UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString
                                                                                      content:content
                                                                                      trigger:nil];
                [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
                    @autoreleasepool {
                        if (error) reportError(error.localizedDescription);
                    }
                }];
            }
        }];
    }
}
