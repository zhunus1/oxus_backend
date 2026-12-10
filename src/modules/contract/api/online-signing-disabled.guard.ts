import { CanActivate, ConflictException, Injectable } from "@nestjs/common";

/** Keep legacy routes discoverable while all contracts are signed manually. */
@Injectable()
export class OnlineSigningDisabledGuard implements CanActivate {
  canActivate(): never {
    throw new ConflictException({
      code: "MANUAL_SIGNATURE_REQUIRED",
      message: "OTP signing is disabled. Use the approved contract signing procedure.",
    });
  }
}
