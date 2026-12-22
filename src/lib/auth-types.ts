export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  id: string;
  role: Role;
  email: string;
  name: string;
}
