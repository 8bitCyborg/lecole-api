import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipRole, MembershipStatus } from '@prisma/client';
import { UserService } from '../user/user.service';
import { AuthDto, LoginDto } from './dto/auth.dto';
import { Tokens } from './types/tokens.type';
import * as bcrypt from 'bcrypt';

import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AuthService {
  /**
   * A real bcrypt hash that no password can match. Compared against when the
   * email is unknown so both branches of signin cost the same amount of time.
   */
  private static readonly DUMMY_HASH =
    '$2b$10$MTI4ri.2ZZMqqIR102DajeNYbt9og63Ggfir6M.jK4iy3BMXKB9uW';

  constructor(
    private userService: UserService,
    private jwtService: JwtService,
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  async signupLocal(dto: AuthDto) {
    const hashedPassword = await this.hashData(dto.password);
    const newUser = await this.userService.createUser({
      email: dto.email,
      firstName: dto.firstName,
      lastName: dto.lastName,
      phone: dto.phone,
      hashedPassword,
    });

    const tokens = await this.getTokens(
      newUser.id,
      newUser.email ?? '',
      null,
      null,
    );
    const hashedRt = await this.hashData(tokens.refresh_token);
    await this.userService.updateHashedRt(newUser.id, hashedRt);

    return { user: AuthService.toPublicUser(newUser), tokens };
  }

  async signinLocal(dto: LoginDto) {
    const user = await this.userService.findByEmail(dto.email);

    // Compare even when the user is unknown, so a missing email is not
    // distinguishable from a wrong password by response time.
    const passwordMatches = await bcrypt.compare(
      dto.password,
      user?.password ?? AuthService.DUMMY_HASH,
    );
    if (!user || !user.password || !passwordMatches)
      throw new ForbiddenException('Incorrect Email/Password');

    const membership = await this.findActiveMembership(user.id);
    if (!membership)
      throw new ForbiddenException('No active school membership');

    const tokens = await this.getTokens(
      user.id,
      user.email ?? '',
      membership.schoolId,
      membership.role,
    );
    const hashedRt = await this.hashData(tokens.refresh_token);
    await this.userService.updateHashedRt(user.id, hashedRt);

    return {
      user: {
        ...AuthService.toPublicUser(user),
        role: membership.role,
      },
      tokens,
    };
  }

  async logout(userId: string) {
    await this.userService.clearHashedRt(userId);
  }

  async refreshTokens(userId: string, rt: string) {
    const user = await this.userService.findById(userId);

    if (!user || !user.hashedRt) throw new ForbiddenException('Access Denied');

    const rtMatches = await bcrypt.compare(rt, user.hashedRt);
    if (!rtMatches) throw new ForbiddenException('Access Denied');

    const membership = await this.findActiveMembership(user.id);
    if (!membership)
      throw new ForbiddenException('No active school membership');

    const tokens = await this.getTokens(
      user.id,
      user.email ?? '',
      membership.schoolId,
      membership.role,
    );
    const hashedRt = await this.hashData(tokens.refresh_token);
    await this.userService.updateHashedRt(user.id, hashedRt);

    return tokens;
  }

  /**
   * Whitelist of the user columns that are safe to hand back to a client.
   * A whitelist rather than a delete-list, so new secret columns cannot leak
   * by default: password and hashedRt are deliberately absent.
   */
  private static toPublicUser(user: {
    id: string;
    email: string | null;
    firstName: string;
    middleName: string | null;
    lastName: string;
    phone: string | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      middleName: user.middleName,
      lastName: user.lastName,
      phone: user.phone,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  /**
   * The membership that scopes a session to a single school.
   * ACTIVE only, so suspended or pending memberships cannot hold a session.
   * Ordered by role so a user in several schools resolves deterministically.
   */
  private findActiveMembership(userId: string) {
    return this.prisma.membership.findFirst({
      where: { userId, status: MembershipStatus.ACTIVE },
      select: { schoolId: true, role: true },
      orderBy: [{ role: 'asc' }, { id: 'asc' }],
    });
  }

  hashData(data: string) {
    return bcrypt.hash(data, 10);
  }

  async getTokens(
    userId: string,
    email: string,
    schoolId: string | null,
    role: MembershipRole | null,
  ): Promise<Tokens> {
    const payload = { sub: userId, email, schoolId, role };
    const [at, rt] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.config.getOrThrow<string>('JWT_AT_SECRET'),
        expiresIn: 60 * 15, // 15 minutes
      }),
      this.jwtService.signAsync(payload, {
        secret: this.config.getOrThrow<string>('JWT_RT_SECRET'),
        expiresIn: 60 * 60 * 24 * 7, // 7 days
      }),
    ]);

    return {
      access_token: at,
      refresh_token: rt,
    };
  }

  async verifyPassword(userId: string, password: string): Promise<boolean> {
    const user = await this.userService.findById(userId);
    if (!user || !user.password) return false;

    return bcrypt.compare(password, user.password);
  }
}
